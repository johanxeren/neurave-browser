using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;

namespace NeuraveBrowser;

internal sealed partial class MainForm : Form
{
    readonly Store store;
    readonly DnsProxy proxy;
    readonly Shell shell;
    readonly string data, icons;
    readonly string? firstUrl;
    readonly List<(string id, CoreWebView2DownloadOperation op)> downloads = [];
    readonly System.Windows.Forms.Timer downloadTimer = new() { Interval = 500 };
    Tabs? tabs;
    CoreWebView2Environment? environment;
    bool fullscreen, wasMaximized, helloSeen;
    Rectangle normalBounds;

    internal Tabs? TabHost => tabs;
    internal Shell Ui => shell;
    internal Store Data => store;
    internal DnsProxy Proxy => proxy;
    internal string DataFolder => data;
    /// <summary>Für den Selbsttest: Download nicht im echten Download-Ordner ablegen.</summary>
    internal string? DownloadTarget;

    public MainForm(string? url, string? folder = null)
    {
        firstUrl = url;
        data = folder ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NeuraveBrowser");
        icons = Path.Combine(data, "icons");
        Directory.CreateDirectory(icons);
        store = new(data);
        proxy = new(store.Settings);
        shell = new(icons);
        Text = "Neurave Browser";
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = shell.View.DefaultBackgroundColor;
        MinimumSize = new(560, 420);
        Size = new(1360, 880);
        StartPosition = FormStartPosition.CenterScreen;
        if (store.Session.Window is [var x, var y, var w, var h] && Screen.AllScreens.Any(s => s.WorkingArea.IntersectsWith(new(x + 40, y, w - 80, 40))))
        {
            StartPosition = FormStartPosition.Manual;
            Bounds = new(x, y, w, h);
        }
        if (store.Session.Maximized) WindowState = FormWindowState.Maximized;
        Controls.Add(shell.View);
        shell.Message += OnMessage;
        shell.View.KeyDown += (_, e) => OnKey(e);
        downloadTimer.Tick += (_, _) => PushDownloads();
        Resize += (_, _) => { FitEdge(); tabs?.Arrange(); tabs?.Changed(); };
        FitEdge();
    }

    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        ApplyTheme();
        try
        {
            proxy.Start();
            // <-loopback>: auch Anfragen an 127.0.0.1 laufen über den Proxy, der sie für Webseiten sperrt.
            var options = new CoreWebView2EnvironmentOptions($"--proxy-server=http://127.0.0.1:{proxy.Port} --proxy-bypass-list=<-loopback> --autoplay-policy=user-gesture-required", "de") { AreBrowserExtensionsEnabled = false };
            environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(data, "Profil"), options);
            await shell.Start(environment);
            shell.View.CoreWebView2.Profile.PreferredColorScheme = Scheme();
            tabs = new(this, shell, store, proxy, environment, icons);
            tabs.Fullscreen += SetFullscreen;
            tabs.Key += OnKey;
            tabs.Downloading += OnDownload;
            if (store.Settings.RestoreSession) tabs.Restore(store.Session);
            if (firstUrl != null || tabs.All.Count == 0) await tabs.Open(firstUrl ?? store.Settings.HomeUrl);
            if (helloSeen) Hello();
        }
        catch (Exception x) when (x is WebView2RuntimeNotFoundException or COMException or UnauthorizedAccessException or IOException)
        {
            MessageBox.Show(this, x is WebView2RuntimeNotFoundException
                ? "Microsoft Edge WebView2 fehlt auf diesem PC. Installiere die „Evergreen Runtime“ von Microsoft und starte den Browser neu."
                : "Der Browser konnte nicht starten.\n\n" + x.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    public void OpenFromOutside(string? url)
    {
        if (!IsHandleCreated) return;
        BeginInvoke(() =>
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            if (url != null && Sites.IsWeb(url)) _ = tabs?.Open(url);
        });
    }

    // ---------- Fenster ----------
    [LibraryImport("dwmapi.dll")]
    private static partial int DwmSetWindowAttribute(nint window, int attribute, ref int value, int size);

    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }

    /// <summary>Entfernt nur die Titelleiste. Rahmen, Schatten, Einrasten und runde Ecken macht weiter Windows.</summary>
    protected override void WndProc(ref Message m)
    {
        const int calculateSize = 0x83, hitTest = 0x84, client = 1, top = 12, topLeft = 13, topRight = 14;
        if (m.Msg == calculateSize && m.WParam != 0 && !fullscreen)
        {
            var before = Marshal.PtrToStructure<Rect>(m.LParam).Top;
            base.WndProc(ref m);
            var rect = Marshal.PtrToStructure<Rect>(m.LParam);
            // Maximierte Fenster ragen um die Rahmenbreite über den Bildschirm hinaus.
            rect.Top = before + (IsZoomed(Handle) ? SystemInformation.FrameBorderSize.Height + SystemInformation.BorderSize.Height * 4 : 0);
            Marshal.StructureToPtr(rect, m.LParam, false);
            m.Result = 0;
            return;
        }
        base.WndProc(ref m);
        // Der schmale Streifen über den Tabs vergrößert das Fenster nach oben.
        if (m.Msg == hitTest && m.Result == client && !fullscreen && WindowState == FormWindowState.Normal)
        {
            var x = (short)(m.LParam.ToInt64() & 0xffff) - Left;
            m.Result = x < 12 ? topLeft : x > Width - 12 ? topRight : top;
        }
    }

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool IsZoomed(nint window);

    void FitEdge()
    {
        var edge = fullscreen || WindowState == FormWindowState.Maximized ? 0 : LogicalToDeviceUnits(5);
        if (Padding.Top != edge) Padding = new(0, edge, 0, 0);
    }

    CoreWebView2PreferredColorScheme Scheme() => store.Settings.Theme switch { "dark" => CoreWebView2PreferredColorScheme.Dark, "light" => CoreWebView2PreferredColorScheme.Light, _ => CoreWebView2PreferredColorScheme.Auto };

    void ApplyTheme()
    {
        var dark = store.Settings.Theme switch
        {
            "dark" => true, "light" => false,
            _ => Microsoft.Win32.Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1) is 0
        };
        var on = dark ? 1 : 0;
        _ = DwmSetWindowAttribute(Handle, 20, ref on, 4);
        var color = dark ? Color.FromArgb(15, 16, 19) : Color.FromArgb(236, 238, 241);
        BackColor = shell.View.DefaultBackgroundColor = color;
    }

    void SetFullscreen(bool on)
    {
        if (on == fullscreen) return;
        fullscreen = on;
        if (on)
        {
            wasMaximized = WindowState == FormWindowState.Maximized;
            normalBounds = wasMaximized ? RestoreBounds : Bounds;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = Screen.FromControl(this).Bounds;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = normalBounds;
            if (wasMaximized) WindowState = FormWindowState.Maximized;
        }
        FitEdge();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason == CloseReason.UserClosing && downloads.Any(d => d.op.State == CoreWebView2DownloadState.InProgress) &&
            MessageBox.Show(this, "Ein Download läuft noch. Beim Schließen wird er abgebrochen.", Text, MessageBoxButtons.OKCancel, MessageBoxIcon.Warning) == DialogResult.Cancel) e.Cancel = true;
        base.OnFormClosing(e);
        if (e.Cancel) return;
        var b = fullscreen ? normalBounds : WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        store.Session.Window = [b.X, b.Y, b.Width, b.Height];
        store.Session.Maximized = fullscreen ? wasMaximized : WindowState == FormWindowState.Maximized;
        store.SetSession(store.Session);
        store.Dispose();
        tabs?.Dispose();
        shell.View.Dispose();
        proxy.Dispose();
    }

    // ---------- Tastatur ----------
    void OnKey(KeyEventArgs e)
    {
        if (tabs == null) return;
        var active = tabs.Active;
        Action? run = e.KeyData switch
        {
            Keys.Control | Keys.T => () => _ = NewTab(),
            Keys.Control | Keys.W or Keys.Control | Keys.F4 => () => { if (active != null) tabs.Close(active); },
            Keys.Control | Keys.Shift | Keys.T => tabs.Reopen,
            Keys.Control | Keys.Tab or Keys.Control | Keys.PageDown => () => tabs.Step(1),
            Keys.Control | Keys.Shift | Keys.Tab or Keys.Control | Keys.PageUp => () => tabs.Step(-1),
            Keys.Control | Keys.L or Keys.F6 or Keys.Alt | Keys.D => FocusAddress,
            Keys.Control | Keys.R or Keys.F5 => () => active?.Core?.Reload(),
            Keys.Alt | Keys.Left => () => active?.Core?.GoBack(),
            Keys.Alt | Keys.Right => () => active?.Core?.GoForward(),
            Keys.Control | Keys.D => () => { if (active is { Url.Length: > 0, Player: false }) { store.ToggleBookmark(active.Url, active.Title); tabs.Changed(); } },
            Keys.Control | Keys.H => () => Panel("history"),
            Keys.Control | Keys.J => () => Panel("downloads"),
            Keys.Control | Keys.Shift | Keys.O => () => Panel("bookmarks"),
            Keys.Control | Keys.Shift | Keys.V => () => Panel("videos"),
            Keys.Alt | Keys.Home => () => { if (store.Settings.HomeUrl is { } home) _ = tabs.Go(active, home); else _ = NewTab(); },
            Keys.F11 => () => { SetFullscreen(!fullscreen); tabs.Arrange(); },
            >= (Keys.Control | Keys.D1) and <= (Keys.Control | Keys.D8) => () => tabs.ActivateAt(e.KeyCode - Keys.D1),
            Keys.Control | Keys.D9 => () => tabs.ActivateAt(int.MaxValue),
            _ => null
        };
        if (run == null) return;
        e.Handled = true;
        // Erst nach dem Tastenereignis ausführen: WebView2 darf darin keine Tabs schließen.
        BeginInvoke(run);
    }

    async Task NewTab() { await tabs!.Open(store.Settings.HomeUrl); FocusAddress(); }
    void FocusAddress() { shell.View.Focus(); shell.Send(new() { ["type"] = "focus" }); }
    void Panel(string name) => shell.Send(new() { ["type"] = "panel", ["name"] = name });

    // ---------- Nachrichten der Oberfläche ----------
    void OnMessage(JsonObject m)
    {
        var cmd = m["cmd"]?.GetValue<string>();
        if (cmd == "hello") { helloSeen = true; if (tabs != null) Hello(); return; }
        if (tabs == null) return;
        string Text(string name) => m[name]?.GetValue<string>() ?? "";
        double Number(string name) => m[name]?.GetValue<double>() ?? 0;
        var tab = tabs.Find(Text("tab")) ?? tabs.Active;
        switch (cmd)
        {
            case "place":
                var dpr = Number("dpr");
                int Px(string name) => (int)Math.Round(Number(name) * dpr);
                tabs.Place(new(Px("x") + shell.View.Left, Px("y") + shell.View.Top, Px("w"), Px("h")), Px("cover"));
                break;
            case "window":
                if (Text("action") == "close") Close();
                else if (Text("action") == "minimize") WindowState = FormWindowState.Minimized;
                else WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                break;
            case "new": _ = NewTab(); break;
            case "open": if (Sites.IsWeb(Text("url"))) _ = tabs.Open(Text("url"), m["background"]?.GetValue<bool>() != true, tab); break;
            case "close": if (tab != null) tabs.Close(tab); break;
            case "activate": if (tab != null) _ = tabs.Activate(tab); break;
            case "move": if (tab != null) tabs.Move(tab, (int)Number("index")); break;
            case "mute": if (tab != null) tabs.ToggleMute(tab); break;
            case "navigate": if (Sites.Address(Text("input"), store.Settings.Search) is { } target) _ = tabs.Go(tab, target); break;
            case "back": tab?.Core?.GoBack(); break;
            case "forward": tab?.Core?.GoForward(); break;
            case "reload": tab?.Core?.Reload(); break;
            case "stop": tab?.Core?.Stop(); break;
            case "popup": if (tab != null) tabs.OpenBlockedPopup(tab); break;
            case "bookmark":
                var url = Text("url").Length > 0 ? Text("url") : tab is { Player: false } ? tab.Url : "";
                if (url.Length > 0) { store.ToggleBookmark(url, tab?.Url == url ? tab.Title : ""); tabs.Changed(); PushHome(); }
                break;
            case "suggest":
                shell.Send(new() { ["type"] = "suggestions", ["query"] = Text("query"), ["items"] = new JsonArray([.. store.Suggest(Text("query"), 7).Select(s => new JsonObject { ["url"] = s.url, ["title"] = s.title, ["bookmark"] = s.bookmark, ["icon"] = Sites.Host(s.url) })]) });
                break;
            case "history": PushHistory(Text("query")); break;
            case "forget":
                store.Forget(Text("url") is { Length: > 0 } one ? one : null);
                if (Text("url").Length == 0) _ = environment == null ? null : shell.View.CoreWebView2.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.BrowsingHistory);
                PushHistory("");
                break;
            case "home": PushHome(); break;
            case "manifest": if (tab != null) _ = tabs.FetchManifest(tab, Text("url")); break;
            case "play": if (tab != null && m["video"] is JsonObject video && Sites.IsWeb(video["url"]?.GetValue<string>() ?? "")) _ = tabs.Play(tab, (JsonObject)video.DeepClone()); break;
            case "copy":
                try { Clipboard.SetText(Text("text")); tabs.Notice("Link kopiert."); }
                catch (Exception e) when (e is ExternalException or ArgumentNullException) { tabs.Notice("Die Zwischenablage ist gerade belegt."); }
                break;
            case "site":
                if (tab == null || Sites.Host(tab.Url) is not { Length: > 0 } host) break;
                void Toggle(HashSet<string> set) { if (!set.Remove(host)) set.Add(host); }
                Toggle(Text("name") == "ads" ? store.Settings.AdsAllowed : store.Settings.PopupsAllowed);
                store.SettingsChanged();
                tabs.Changed();
                if (Text("name") == "ads") tab.Core?.Reload();
                break;
            case "setting": Setting(Text("name"), m["value"]); break;
            case "clear": _ = ClearData(); break;
            case "download": Download(Text("id"), Text("action")); break;
            case "engine.status": PushSettings(); break;
        }
    }

    void Hello() { PushSettings(); tabs!.PushState(); PushHome(); PushDownloads(); }

    void PushHome() => shell.Send(new()
    {
        ["type"] = "home",
        ["bookmarks"] = new JsonArray([.. store.Bookmarks.Select(b => new JsonObject { ["url"] = b.Url, ["title"] = b.Title, ["icon"] = Sites.Host(b.Url) })]),
        ["frequent"] = new JsonArray([.. store.Frequent(12).Select(v => new JsonObject { ["url"] = v.Url, ["title"] = v.Title, ["icon"] = Sites.Host(v.Url) })])
    });

    void PushHistory(string query) => shell.Send(new()
    {
        ["type"] = "history",
        ["items"] = new JsonArray([.. store.History(query, 300).Select(v => new JsonObject { ["url"] = v.Url, ["title"] = v.Title, ["time"] = v.Last.ToUnixTimeMilliseconds(), ["icon"] = Sites.Host(v.Url) })])
    });

    void PushSettings()
    {
        var s = store.Settings;
        shell.Send(new()
        {
            ["type"] = "settings", ["adblock"] = s.Adblock, ["secureDns"] = s.SecureDns, ["allowLocal"] = s.AllowLocal, ["restoreSession"] = s.RestoreSession,
            ["saveHistory"] = s.SaveHistory, ["savePasswords"] = s.SavePasswords, ["search"] = s.Search, ["theme"] = s.Theme, ["startPage"] = s.StartPage,
            ["engine"] = shell.EngineStatus, ["engineUpdated"] = shell.EngineUpdated, ["version"] = Application.ProductVersion.Split('+')[0]
        });
    }

    void Setting(string name, JsonNode? value)
    {
        var s = store.Settings;
        if (name is "search" or "theme" or "startPage")
        {
            var text = value!.GetValue<string>();
            if (name == "search") s.Search = text; else if (name == "theme") s.Theme = text; else s.StartPage = text;
        }
        else
        {
            var on = value!.GetValue<bool>();
            switch (name)
            {
                case "adblock": s.Adblock = on; break;
                case "secureDns": s.SecureDns = on; proxy.ClearCache(); break;
                case "allowLocal": s.AllowLocal = on; break;
                case "restoreSession": s.RestoreSession = on; break;
                case "saveHistory": s.SaveHistory = on; break;
                case "savePasswords": s.SavePasswords = on; break;
            }
        }
        store.SettingsChanged();
        if (name == "theme") { ApplyTheme(); shell.View.CoreWebView2.Profile.PreferredColorScheme = Scheme(); }
        tabs!.ApplySettings();
        tabs.Changed();
        PushSettings();
    }

    async Task ClearData()
    {
        await shell.View.CoreWebView2.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.Cookies | CoreWebView2BrowsingDataKinds.DiskCache | CoreWebView2BrowsingDataKinds.LocalStorage | CoreWebView2BrowsingDataKinds.CacheStorage | CoreWebView2BrowsingDataKinds.ServiceWorkers);
        tabs?.Notice("Cookies und Zwischenspeicher sind gelöscht.");
    }

    // ---------- Downloads ----------
    void OnDownload(CoreWebView2DownloadStartingEventArgs e)
    {
        e.Handled = true;
        if (DownloadTarget != null) e.ResultFilePath = DownloadTarget;
        var path = e.ResultFilePath;
        for (var n = 1; File.Exists(path) || downloads.Any(d => d.op.State == CoreWebView2DownloadState.InProgress && d.op.ResultFilePath == path); n++)
            path = Path.Combine(Path.GetDirectoryName(e.ResultFilePath)!, $"{Path.GetFileNameWithoutExtension(e.ResultFilePath)} ({n}){Path.GetExtension(e.ResultFilePath)}");
        e.ResultFilePath = path;
        var op = e.DownloadOperation;
        downloads.Insert(0, (Guid.NewGuid().ToString("N")[..8], op));
        op.StateChanged += (_, _) => PushDownloads();
        downloadTimer.Start();
        PushDownloads();
        tabs?.Notice("Download gestartet: " + Path.GetFileName(path));
    }

    void PushDownloads()
    {
        if (downloads.All(d => d.op.State != CoreWebView2DownloadState.InProgress)) downloadTimer.Stop();
        shell.Send(new()
        {
            ["type"] = "downloads",
            ["items"] = new JsonArray([.. downloads.Select(d => new JsonObject
            {
                ["id"] = d.id, ["name"] = Path.GetFileName(d.op.ResultFilePath), ["host"] = Sites.Host(d.op.Uri), ["received"] = d.op.BytesReceived, ["total"] = d.op.TotalBytesToReceive is { } t ? (double)t : 0,
                ["state"] = d.op.State switch { CoreWebView2DownloadState.InProgress => "running", CoreWebView2DownloadState.Completed => "done", _ => d.op.CanResume ? "paused" : "failed" }
            })])
        });
    }

    void Download(string id, string action)
    {
        var op = downloads.Find(d => d.id == id).op;
        if (op == null) return;
        switch (action)
        {
            case "pause": op.Pause(); break;
            case "resume": op.Resume(); downloadTimer.Start(); break;
            case "cancel": op.Cancel(); break;
            case "remove": downloads.RemoveAll(d => d.id == id); break;
            case "show": if (File.Exists(op.ResultFilePath)) Process.Start("explorer.exe", $"/select,\"{op.ResultFilePath}\""); else tabs?.Notice("Die Datei liegt nicht mehr dort."); break;
        }
        PushDownloads();
    }
}
