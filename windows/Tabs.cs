using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace NeuraveBrowser;

internal sealed class Tab
{
    public string Id { get; } = Guid.NewGuid().ToString("N")[..12];
    /// <summary>Fehlt bei wiederhergestellten Tabs, bis sie zum ersten Mal geöffnet werden.</summary>
    public WebView2? View;
    public CoreWebView2? Core => View?.CoreWebView2;
    public string Url = "", Title = "", Icon = "", Pending = "", BlockedPopup = "", Intent = "", Target = "";
    public long IntentUntil, LastActive = Environment.TickCount64;
    /// <summary>Neuer Tab: Bis dahin gehört der Fokus der Adressleiste, auch wenn die Startseite ihn haben will.</summary>
    public long TypingUntil;
    public bool Typing => Environment.TickCount64 < TypingUntil;
    /// <summary>Tab, aus dem dieser geöffnet wurde. Beim Schließen geht es dorthin zurück.</summary>
    public Tab? Opener;
    public ulong Navigation;
    /// <summary>Die Seite hat ihre Adresse selbst geändert (etwa YouTube) und steht noch nicht im Verlauf.</summary>
    public bool Moved, IntentBackground;
    public bool Loading, Audible, Muted, Player, Pinned;
    /// <summary>Private Tabs teilen sich ein Profil, das mit dem letzten von ihnen verschwindet, und hinterlassen nichts auf dem PC.</summary>
    public bool Private;
    public double Zoom = 1;
    public int Blocked;
    public JsonObject? Video;
    public MediaHeaders Headers = new("", "", "");
    public readonly Dictionary<string, MediaHeaders> Media = new();
    public readonly HashSet<string> Manifests = [];
    /// <summary>Werberegeln je Domain, angemeldet für den Start der Seite.</summary>
    public readonly Dictionary<string, Rules> Rules = new(StringComparer.OrdinalIgnoreCase);
}

/// <summary>Skripte für eine Domain und ihre Kennungen in WebView2.</summary>
internal sealed record Rules(Task<string[]> Code, Task<string[]> Ids);

/// <summary>Alle Tabs samt Werbe-, Popup- und Weiterleitungsschutz und Videoerkennung.</summary>
internal sealed class Tabs : IDisposable
{
    const int SleepAfter = 15 * 60_000;
    readonly Control owner;
    readonly Panel panel = new() { Visible = false };
    readonly Shell shell;
    readonly Store store;
    readonly DnsProxy proxy;
    readonly MediaClient media;
    public MediaClient Media => media;
    readonly CoreWebView2Environment environment;
    readonly string icons, script;
    /// <summary>Reine Werbedomains aus den Filterlisten, für Weiterleitungen und neue Fenster.</summary>
    readonly HashSet<string> adHosts;
    readonly List<Tab> tabs = [];
    readonly Stack<SavedTab> closed = new();
    /// <summary>In privaten Tabs umgeschaltete Hosts (Werbung, Popups) und deren Zoom. Wird nie gespeichert.</summary>
    readonly HashSet<string> privateAds = new(StringComparer.OrdinalIgnoreCase), privatePopups = new(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string, double> privateZoom = new(StringComparer.OrdinalIgnoreCase);
    readonly System.Windows.Forms.Timer push = new() { Interval = 60 }, sleep = new() { Interval = 60_000 };
    Rectangle area;
    int cover;
    bool pageFullscreen, disposed, holding = true;

    public Tab? Active { get; private set; }
    public IReadOnlyList<Tab> All => tabs;
    public event Action<bool>? Fullscreen;
    public event Action<KeyEventArgs>? Key;
    /// <summary>Die Seite hat den Fokus genommen, obwohl gerade in die Adressleiste getippt wird.</summary>
    public event Action? KeepTyping;
    /// <summary>Ablauf für den Selbsttest.</summary>
    public event Action<string>? Trace;

    public Tabs(Control owner, Shell shell, Store store, DnsProxy proxy, CoreWebView2Environment environment, string icons)
    {
        (this.owner, this.shell, this.store, this.proxy, this.environment, this.icons) = (owner, shell, store, proxy, environment, icons);
        media = new(proxy);
        script = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "ui", "vendor", "detect.js"));
        adHosts = new(File.ReadLines(Path.Combine(AppContext.BaseDirectory, "ui", "vendor", "hosts.txt")), StringComparer.OrdinalIgnoreCase);
        owner.Controls.Add(panel);
        push.Tick += (_, _) => { push.Stop(); PushState(); };
        sleep.Tick += (_, _) => Sleep();
        sleep.Start();
    }

    // ---------- Anordnung ----------
    /// <summary>cover: so viele Pixel der Seite verdeckt die Oberfläche oben, etwa für Vorschläge.</summary>
    public void Place(Rectangle bounds, int covered) { (area, cover) = (bounds, covered); Arrange(); }

    public void Arrange() { if (Program.Variante == 0) ArrangeAlt(); else ArrangeNeu(); }

    public void ArrangeAlt()
    {
        if (disposed) return;
        var bounds = pageFullscreen ? owner.ClientRectangle : area;
        var hidden = pageFullscreen ? 0 : Math.Min(cover, bounds.Height);
        panel.Visible = Active is { View: not null, Url.Length: > 0 } && bounds is { Width: > 0, Height: > 0 };
        panel.Bounds = new(bounds.X, bounds.Y + hidden, bounds.Width, bounds.Height - hidden);
        // Die Seite behält Lage und Größe, nur ihr oberer Streifen wird abgeschnitten. So springt nichts.
        if (bounds.Width > 0 && Active?.View is { } view) view.Bounds = new(0, -hidden, bounds.Width, bounds.Height);
        if (panel.Visible) panel.BringToFront();
        foreach (var t in tabs) if (t.View != null) t.View.Visible = t == Active;
    }

    public void ArrangeNeu()
    {
        if (disposed) return;
        var bounds = pageFullscreen ? owner.ClientRectangle : area;
        var hidden = pageFullscreen ? 0 : Math.Min(cover, bounds.Height);
        var view = bounds is { Width: > 0, Height: > 0 } && Active is { Url.Length: > 0 } ? Active.View : null;
        // Jede Seite darf hier höchstens einmal umschalten: erst die anderen verbergen, dann diese an ihren Platz, dann den Rahmen zeigen.
        // Blendet eine Seite kurz hintereinander ein und aus, spielen WebView2 und sein Browserprozess sich beide Zustände endlos zu, und das Fenster steht.
        foreach (var t in tabs) if (t.View is { } other && other != view) other.Visible = false;
        if (view == null) { panel.Visible = false; return; }
        panel.Bounds = new(bounds.X, bounds.Y + hidden, bounds.Width, bounds.Height - hidden);
        // Die Seite behält Lage und Größe, nur ihr oberer Streifen wird abgeschnitten. So springt nichts.
        view.Bounds = new(0, -hidden, bounds.Width, bounds.Height);
        panel.Visible = true;
        view.Visible = true;
        if (owner.Controls.GetChildIndex(panel) != 0) panel.BringToFront();
    }

    // ---------- Öffnen, Schließen, Wechseln ----------
    public Tab? Find(string? id) => tabs.Find(t => t.Id == id);

    public void Restore(Session session)
    {
        foreach (var saved in session.Tabs.Where(s => Sites.IsWeb(s.Url))) tabs.Add(new Tab { Url = saved.Url, Title = saved.Title, Icon = IconOf(saved.Url), Pinned = saved.Pinned });
        if (tabs.Count > 0) _ = Activate(tabs[Math.Clamp(session.Active, 0, tabs.Count - 1)]);
    }

    public async Task<Tab> Open(string? url, bool activate = true, Tab? after = null, bool typing = false, bool? hidden = null)
    {
        var tab = new Tab { Private = hidden ?? after?.Private ?? false, Opener = after, TypingUntil = typing ? Environment.TickCount64 + 10_000 : 0 };
        tabs.Insert(after != null && tabs.Contains(after) ? Behind(after) : tabs.Count, tab);
        if (url != null) (tab.Url, tab.Loading) = (url, true);
        if (activate) await Activate(tab); else if (url != null) await Ensure(tab, true);
        Changed();
        return tab;
    }

    async Task Ensure(Tab tab, bool navigate)
    {
        if (tab.View != null) return;
        var view = tab.View = new WebView2 { Visible = false, DefaultBackgroundColor = Color.White, Bounds = new(Point.Empty, area.Size) };
        view.GotFocus += (_, _) =>
        {
            Trace?.Invoke("Fokus in der Seite" + (tab.Typing ? ", obwohl getippt wird" : ""));
            // Ein Klick in die Seite ist gewollt.
            if (tab == Active && tab.Typing) { if (MouseDown()) tab.TypingUntil = 0; else KeepTyping?.Invoke(); }
        };
        view.VisibleChanged += (_, _) => Trace?.Invoke($"Ansicht {tab.Id[..Math.Min(4, tab.Id.Length)]} sichtbar={view.Visible}");
        view.SizeChanged += (_, _) => Trace?.Invoke($"Ansicht {tab.Id[..Math.Min(4, tab.Id.Length)]} Größe={view.Size}");
        panel.Controls.Add(view);
        // Schon vor dem Anlegen zeigen, denn WebView2 beginnt sichtbar. So gibt es nichts umzuschalten.
        if (tab == Active && Program.Variante == 2)
        {
            Arrange();
            using var empty = view.CreateGraphics();
            empty.Clear(owner.BackColor); // Bis die Seite da ist, malt WebView2 selbst nichts.
        }
        CoreWebView2ControllerOptions? options = null;
        if (tab.Private) { options = environment.CreateCoreWebView2ControllerOptions(); options.IsInPrivateModeEnabled = true; }
        await view.EnsureCoreWebView2Async(environment, options);
        if (!tabs.Contains(tab)) return;
        await Setup(tab, view);
        if (navigate && tab.Url.Length > 0) Navigate(tab, tab.Url);
    }

    public async Task Activate(Tab tab)
    {
        if (Active is { } old && old != tab)
        {
            old.LastActive = Environment.TickCount64;
            // Sonst füllt der neue Tab das Fenster ohne Tableiste, und nichts führt zurück.
            LeaveFullscreen();
        }
        Active = tab;
        tab.LastActive = Environment.TickCount64;
        Changed();
        Arrange();
        if (tab.Url.Length > 0) await Ensure(tab, true);
        if (tab.Core is { IsSuspended: true } core) core.Resume();
        Arrange();
        if (tab == Active && tab.Url.Length > 0 && !tab.Typing) tab.View?.Focus();
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern short GetAsyncKeyState(int key);
    static bool MouseDown() => (GetAsyncKeyState(1) | GetAsyncKeyState(2)) < 0;

    /// <summary>Beendet das Vollbild einer Seite. false: Es war keines aktiv.</summary>
    public bool LeaveFullscreen()
    {
        if (!pageFullscreen) return false;
        _ = Active?.Core?.ExecuteScriptAsync("document.fullscreenElement&&document.exitFullscreen()");
        SetFullscreen(false);
        return true;
    }

    public void Close(Tab tab)
    {
        var index = tabs.IndexOf(tab);
        if (index < 0) return;
        if (tab is { Url.Length: > 0, Player: false, Private: false }) closed.Push(new(tab.Url, tab.Title));
        tabs.RemoveAt(index);
        if (tab == Active) { Active = null; if (pageFullscreen) SetFullscreen(false); }
        if (tab.View != null) { panel.Controls.Remove(tab.View); tab.View.Dispose(); }
        if (tab.Private && !tabs.Any(t => t.Private)) { privateAds.Clear(); privatePopups.Clear(); privateZoom.Clear(); }
        shell.Send(new() { ["type"] = "tab.closed", ["tab"] = tab.Id });
        if (tabs.Count == 0) _ = Open(store.Settings.HomeUrl); else if (Active == null) _ = Activate(tab.Opener is { } opener && tabs.Contains(opener) ? opener : tabs[Math.Min(index, tabs.Count - 1)]);
        Changed();
    }

    public void Reopen() { if (closed.TryPop(out var last)) _ = Open(last.Url); }
    int Pins => tabs.Count(t => t.Pinned);
    /// <summary>Platz direkt hinter einem Tab, aber nie zwischen den angehefteten.</summary>
    int Behind(Tab tab) => Math.Max(tabs.IndexOf(tab) + 1, Pins);
    /// <summary>Angeheftete Tabs bleiben vorn, alle anderen dahinter.</summary>
    public void Move(Tab tab, int index)
    {
        if (!tabs.Remove(tab)) return;
        tabs.Insert(tab.Pinned ? Math.Clamp(index, 0, Pins) : Math.Clamp(index, Pins, tabs.Count), tab);
        Changed();
    }
    public void Pin(Tab tab) { if (tab.Player || tab.Private) return; tab.Pinned = !tab.Pinned; Move(tab, tab.Pinned ? int.MaxValue : 0); }
    public void CloseOthers(Tab keep) { foreach (var t in tabs.Where(t => t != keep && !t.Pinned).ToList()) Close(t); if (Active != keep) _ = Activate(keep); }
    public void Step(int by) { if (Active != null && tabs.Count > 1) _ = Activate(tabs[(tabs.IndexOf(Active) + by + tabs.Count) % tabs.Count]); }
    public void ActivateAt(int index) { if (tabs.Count > 0) _ = Activate(tabs[Math.Min(index, tabs.Count - 1)]); }

    public async Task Go(Tab? tab, string url)
    {
        if (tab == null || tab.Player) { await Open(url, hidden: tab?.Private); return; }
        (tab.Url, tab.Loading, tab.Navigation, tab.TypingUntil) = (url, true, 0, 0);
        if (tab.View == null) await Ensure(tab, true); else Navigate(tab, url);
        Arrange();
        if (tab == Active) tab.View?.Focus();
        Changed();
    }

    async void Navigate(Tab tab, string url)
    {
        tab.Target = url;
        // Vor dem Laden anmelden, dann gelten die Regeln sicher ab dem ersten Skript.
        if (Guarded(tab, url) && Sites.IsWeb(url)) await Task.WhenAny(Prepare(tab, url).Ids, Task.Delay(2000));
        if (tab.Target != url || !tabs.Contains(tab)) return; // Inzwischen eine neue Eingabe.
        tab.Url = url;
        try { tab.Core?.Navigate(url); }
        catch (ArgumentException) { tab.Loading = false; Notice("Diese Adresse ist ungültig."); }
    }

    public void ToggleMute(Tab tab) { if (tab.Core is { } core) core.IsMuted = !core.IsMuted; }

    public async Task Play(Tab from, JsonObject video)
    {
        var url = video["url"]!.GetValue<string>();
        var tab = new Tab { Player = true, Private = from.Private, Video = video, Url = Shell.Origin + "/player.html", Title = "Player: " + video["title"]?.GetValue<string>(), Loading = true, Headers = HeadersFor(from, url), Opener = from };
        tabs.Insert(Behind(from), tab);
        await Activate(tab);
    }

    void Sleep()
    {
        foreach (var t in tabs.Where(t => t != Active && t.Core is { IsSuspended: false } && !t.Audible && !t.Loading && Environment.TickCount64 - t.LastActive > SleepAfter))
            _ = t.Core!.TrySuspendAsync();
    }

    // ---------- Einrichtung eines Tabs ----------
    async Task Setup(Tab tab, WebView2 view)
    {
        var core = view.CoreWebView2;
        var s = core.Settings;
        s.AreHostObjectsAllowed = false;
        s.IsPasswordAutosaveEnabled = s.IsGeneralAutofillEnabled = store.Settings.SavePasswords && !tab.Private;
        view.ZoomFactorChanged += (_, _) => OnZoom(tab, view);
        view.KeyDown += (_, e) => Key?.Invoke(e);
        core.DocumentTitleChanged += (_, _) =>
        {
            if (tab.Player) return;
            tab.Title = core.DocumentTitle;
            if (!tab.Private)
            {
                if (tab.Moved) { tab.Moved = false; store.Visited(tab.Url, tab.Title); }
                store.Retitle(tab.Url, tab.Title);
            }
            Changed();
        };
        core.ContainsFullScreenElementChanged += (_, _) => { if (tab == Active) SetFullscreen(core.ContainsFullScreenElement); };
        core.IsDocumentPlayingAudioChanged += (_, _) => { tab.Audible = core.IsDocumentPlayingAudio; Changed(); };
        core.IsMutedChanged += (_, _) => { tab.Muted = core.IsMuted; Changed(); };
        // Erst nach dem Ereignis: WebView2 darf sich darin nicht selbst schließen.
        core.WindowCloseRequested += (_, _) => owner.BeginInvoke(() => Close(tab));
        core.NavigationCompleted += (_, e) =>
        {
            Trace?.Invoke($"Fertig {core.Source}: {e.WebErrorStatus}"); 
            // Abbruch einer Navigation, die schon von der nächsten abgelöst ist.
            if (!tab.Player && e.NavigationId != tab.Navigation) return;
            tab.Loading = false;
            if (tab.Typing) tab.TypingUntil = Math.Min(tab.TypingUntil, Environment.TickCount64 + 1000);
            // Downloads und abgebrochene Seiten lassen die alte Seite stehen. Dann gehört auch wieder deren Adresse in die Leiste.
            if (!tab.Player && !e.IsSuccess) Located(tab, core);
            Changed();
        };
        core.ProcessFailed += (_, e) =>
        {
            if (e.ProcessFailedKind is not (CoreWebView2ProcessFailedKind.RenderProcessExited or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)) return;
            tab.Loading = false;
            Notice("Die Seite reagiert nicht mehr. Lade sie neu.");
            Changed();
        };
        core.DownloadStarting += (_, e) => Downloading?.Invoke(tab, e);
        if (tab.Player) { SetupPlayer(tab, core); return; }

        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) => OnRequest(tab, e);
        core.WebResourceResponseReceived += (_, e) => OnResponse(tab, e);
        core.NewWindowRequested += (_, e) => OnNewWindow(tab, e);
        core.NavigationStarting += (_, e) => OnNavigation(tab, e);
        core.ContextMenuRequested += (_, e) =>
        {
            if (e.ContextMenuTarget is { HasLinkUri: true } target) (tab.Intent, tab.IntentUntil, tab.IntentBackground) = (target.LinkUri, Environment.TickCount64 + 30_000, false);
            AddMenu(tab, e);
        };
        core.LaunchingExternalUriScheme += (_, e) =>
        {
            if (!e.IsUserInitiated) { e.Cancel = true; Notice("Die Seite wollte ungefragt eine App öffnen. Das wurde blockiert."); }
        };
        core.PermissionRequested += (_, e) =>
        {
            // Kamera, Mikrofon und Standort fragt der Browser selbst ab. Benachrichtigungen sind fast immer Spam.
            if (e.PermissionKind == CoreWebView2PermissionKind.Notifications) e.State = CoreWebView2PermissionState.Deny;
        };
        core.SourceChanged += (_, e) =>
        {
            tab.Moved = !e.IsNewDocument && Sites.IsWeb(core.Source) && core.Source.Split('#')[0] != tab.Url.Split('#')[0];
            Located(tab, core);
            Changed();
        };
        core.HistoryChanged += (_, _) => Changed();
        core.ContentLoading += (_, e) =>
        {
            (tab.Blocked, tab.BlockedPopup) = (0, "");
            ShowZoom(tab);
            tab.Media.Clear();
            tab.Manifests.Clear();
            shell.Send(new() { ["type"] = "media.clear", ["tab"] = tab.Id });
            if (!e.IsErrorPage && Sites.IsWeb(core.Source)) { if (!tab.Private) store.Visited(core.Source, ""); _ = Style(tab, tab.Url, core.ExecuteScriptAsync); }
        };
        core.FaviconChanged += async (_, _) => { if (!tab.Private) await SaveIcon(tab, core); };
        core.WebMessageReceived += (_, e) => OnScript(tab, e, core.ExecuteScriptAsync, core.Source);
        core.FrameCreated += (_, e) => OnFrame(tab, e.Frame);
        await core.AddScriptToExecuteOnDocumentCreatedAsync(script);
    }

    /// <summary>Eingebettete Player laufen in Rahmen. Deren Meldungen kommen nur hier an, nicht beim Tab selbst.</summary>
    void OnFrame(Tab tab, CoreWebView2Frame frame)
    {
        var url = "";
        frame.WebMessageReceived += (_, e) => OnScript(tab, e, frame.ExecuteScriptAsync, e.Source);
        frame.NavigationStarting += (_, e) => url = e.Uri;
        frame.ContentLoading += async (_, _) =>
        {
            if (Sites.IsWeb(url)) await Style(tab, url, frame.ExecuteScriptAsync);
        };
        frame.FrameCreated += (_, e) => OnFrame(tab, e.Frame);
    }

    void Located(Tab tab, CoreWebView2 core)
    {
        tab.Url = core.Source == "about:blank" ? "" : core.Source;
        tab.Icon = IconOf(tab.Url);
        if (tab == Active) Arrange();
    }

    void SetFullscreen(bool on) { pageFullscreen = on; Fullscreen?.Invoke(on); Arrange(); }

    string IconOf(string url) => Sites.Host(url) is { Length: > 0 } h && File.Exists(Path.Combine(icons, h + ".png")) ? h : "";

    async Task SaveIcon(Tab tab, CoreWebView2 core)
    {
        try
        {
            var host = Sites.Host(core.Source);
            if (host.Length == 0 || core.FaviconUri.Length == 0) return;
            using var stream = await core.GetFaviconAsync(CoreWebView2FaviconImageFormat.Png);
            using var copy = new MemoryStream();
            await stream.CopyToAsync(copy);
            if (copy.Length is 0 or > 200_000) return;
            await File.WriteAllBytesAsync(Path.Combine(icons, host + ".png"), copy.ToArray());
            tab.Icon = IconOf(tab.Url);
            Changed();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Runtime.InteropServices.COMException or InvalidOperationException) { }
    }

    // ---------- Werbeschutz ----------
    bool Protected(Tab tab) => Guarded(tab, tab.Url);
    bool Guarded(Tab tab, string url) => store.Settings.Adblock && !AdsAllowed(tab, Sites.Host(url));
    bool AdsAllowed(Tab tab, string host) => store.Settings.AdsAllowed.Contains(host) != (tab.Private && privateAds.Contains(host));
    bool PopupsAllowed(Tab tab, string host) => store.Settings.PopupsAllowed.Contains(host) != (tab.Private && privatePopups.Contains(host));

    /// <summary>Schaltet Werbung oder Popups für die Seite um. In privaten Tabs gilt das nur, bis sie geschlossen sind.</summary>
    public void ToggleSite(Tab tab, bool ads)
    {
        if (Sites.Host(tab.Url) is not { Length: > 0 } host) return;
        var set = tab.Private ? ads ? privateAds : privatePopups : ads ? store.Settings.AdsAllowed : store.Settings.PopupsAllowed;
        if (!set.Remove(host)) set.Add(host);
        if (!tab.Private) store.SettingsChanged();
        Changed();
        if (ads) tab.Core?.Reload();
    }

    static string Kind(CoreWebView2WebResourceContext c) => c switch
    {
        CoreWebView2WebResourceContext.Document => "sub_frame",
        CoreWebView2WebResourceContext.Stylesheet => "stylesheet",
        CoreWebView2WebResourceContext.Image => "image",
        CoreWebView2WebResourceContext.Media => "media",
        CoreWebView2WebResourceContext.Font => "font",
        CoreWebView2WebResourceContext.Script => "script",
        CoreWebView2WebResourceContext.XmlHttpRequest or CoreWebView2WebResourceContext.Fetch or CoreWebView2WebResourceContext.EventSource => "xmlhttprequest",
        CoreWebView2WebResourceContext.Websocket => "websocket",
        CoreWebView2WebResourceContext.Ping => "ping",
        CoreWebView2WebResourceContext.CspViolationReport => "csp_report",
        _ => "other"
    };

    async void OnRequest(Tab tab, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var url = e.Request.Uri;
        if (!Sites.IsWeb(url) || !Protected(tab)) return;
        var kind = Kind(e.ResourceContext);
        using var deferral = e.GetDeferral();
        try
        {
            // Die Seite selbst prüft OnNavigation. Sie wartet hier nur, bis ihre Regeln angemeldet sind.
            if (kind == "sub_frame" && url == tab.Pending.Split('#')[0]) { await Hold(tab, url); return; }
            var (block, contentType, body) = await shell.Match(url, tab.Url.Length > 0 ? tab.Url : tab.Pending, kind);
            if (block)
            {
                if (kind == "sub_frame") e.Response = environment.CreateWebResourceResponse(new MemoryStream("<!doctype html>"u8.ToArray()), 200, "OK", "Content-Type: text/html");
                else e.Response = environment.CreateWebResourceResponse(null, 403, "Blocked", "Content-Type: text/plain");
                tab.Blocked++;
                Changed();
            }
            else if (body != null && contentType != null)
            {
                var coded = contentType.EndsWith(";base64");
                e.Response = environment.CreateWebResourceResponse(new MemoryStream(coded ? Convert.FromBase64String(body) : Encoding.UTF8.GetBytes(body)), 200, "OK",
                    $"Content-Type: {(coded ? contentType[..^7] : contentType)}\r\nAccess-Control-Allow-Origin: *");
            }
            else if (kind == "sub_frame") await Hold(tab, url);
        }
        catch (Exception x) when (x is ObjectDisposedException or InvalidOperationException or FormatException or System.Runtime.InteropServices.COMException) { }
    }

    /// <summary>Meldet die Regeln einer Domain an, damit sie vor dem ersten Skript der Seite laufen. Danach käme Videowerbung durch.</summary>
    Rules Prepare(Tab tab, string url)
    {
        var host = Sites.Host(url);
        if (tab.Rules.TryGetValue(host, out var rules)) return rules;
        if (tab.Rules.Count >= 40) Forget(tab);
        var code = Compile(tab, url, host);
        return tab.Rules[host] = new(code, Register(tab, code));
    }

    async Task<string[]> Compile(Tab tab, string url, string host)
    {
        await Task.Yield(); // Erst eintragen lassen, dann gegebenenfalls wieder austragen.
        var (styles, scripts) = await shell.Cosmetics(url, null);
        if (styles.Length == 0 && scripts.Length == 0) tab.Rules.Remove(host); // Keine Antwort: beim nächsten Mal neu versuchen.
        // Einzeln, damit ein fehlerhaftes Skript die übrigen nicht mitreißt. Jedes läuft je Dokument nur einmal.
        return [.. scripts.Append(styles.Length > 0 ? Sheet(styles) : "").Where(c => c.Length > 0)
            .Select((c, i) => $"(()=>{{if(location.hostname!=={JsonSerializer.Serialize(host)})return;if(!window.__nbRules)Object.defineProperty(window,'__nbRules',{{value:{{}}}});if(__nbRules[{i}])return;__nbRules[{i}]=1;\n{c}\n}})()")];
    }

    static async Task<string[]> Register(Tab tab, Task<string[]> code)
    {
        try { return tab.Core is { } core ? await Task.WhenAll((await code).Select(core.AddScriptToExecuteOnDocumentCreatedAsync)) : []; }
        catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException or System.Runtime.InteropServices.COMException) { return []; }
    }

    /// <summary>Lässt eine Seite kurz warten, bis ihre Regeln angemeldet sind.</summary>
    async Task Hold(Tab tab, string url)
    {
        if (!holding) return;
        var fair = shell.EngineReady;
        var ids = Prepare(tab, url).Ids;
        if (await Task.WhenAny(ids, Task.Delay(2000)) == ids || !fair) return;
        // Nimmt WebView2 während des Ladens keine Skripte an, bringt das Warten nichts. Dann bleiben die Wege über Navigate und Style.
        holding = false;
        Trace?.Invoke("Anhalten abgeschaltet: " + url);
    }

    static void Forget(Tab tab)
    {
        var old = tab.Rules.Values.ToArray();
        tab.Rules.Clear();
        foreach (var rules in old) _ = Remove(rules.Ids);
        async Task Remove(Task<string[]> ids)
        {
            try { foreach (var id in await ids) tab.Core?.RemoveScriptToExecuteOnDocumentCreated(id); }
            catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException or System.Runtime.InteropServices.COMException) { }
        }
    }

    /// <summary>Zweiter Weg für Seiten, vor deren Start die Regeln nicht angemeldet waren, etwa nach Weiterleitungen.</summary>
    async Task Style(Tab tab, string url, Func<string, Task<string>> execute)
    {
        if (Protected(tab)) await Run(await Prepare(tab, url).Code, execute);
    }

    static async Task Run(string[] code, Func<string, Task<string>> execute)
    {
        try { foreach (var c in code) await execute(c); }
        catch (Exception e) when (e is InvalidOperationException or ObjectDisposedException or System.Runtime.InteropServices.COMException) { }
    }

    /// <summary>Als adoptedStyleSheet, denn ein style-Element verbieten viele Seiten über ihre Content-Security-Policy.</summary>
    static string Sheet(string styles) =>
        "(()=>{const s=new CSSStyleSheet();s.replaceSync(" + JsonSerializer.Serialize(styles) +
        ");const add=()=>{if(!document.adoptedStyleSheets.includes(s))document.adoptedStyleSheets=[...document.adoptedStyleSheets,s]};add();addEventListener('load',add)})()";

    // ---------- Popups und Weiterleitungen ----------
    void OnNavigation(Tab tab, CoreWebView2NavigationStartingEventArgs e)
    {
        var url = e.Uri;
        tab.Navigation = e.NavigationId;
        if (url.StartsWith(Shell.Origin, StringComparison.OrdinalIgnoreCase)) { e.Cancel = true; return; }
        Trace?.Invoke($"Navigation {url} (Klick {e.IsUserInitiated}, Weiterleitung {e.IsRedirected}, {e.NavigationKind}) von {tab.Url}");
        // Ein Klick allein genügt nicht als Freigabe, denn Werbung hängt sich oft an Klicks auf die Seite.
        // Eigene Eingaben stehen schon in tab.Url, angeklickte Links in tab.Intent. Formulare an andere Ziele laufen ungestört weiter.
        if (e.NavigationKind == CoreWebView2NavigationKind.NewDocument && tab.Url.Length > 0 && Protected(tab) && IsAd(url) && Sites.Site(url) != Sites.Site(tab.Url) && !Wanted(tab, url))
        {
            e.Cancel = true;
            tab.BlockedPopup = url;
            tab.Blocked++;
            shell.Send(new() { ["type"] = "popup", ["tab"] = tab.Id, ["host"] = Sites.Host(url), ["canOpen"] = true, ["redirect"] = true });
            Changed();
            return;
        }
        tab.Pending = url;
        tab.Loading = true;
        if (!Guarded(tab, url)) Forget(tab); else if (Sites.IsWeb(url)) Prepare(tab, url);
        Changed();
    }

    bool IsAd(string url)
    {
        for (var host = Sites.Host(url); host.Contains('.'); host = host[(host.IndexOf('.') + 1)..]) if (adHosts.Contains(host)) return true;
        return false;
    }

    static bool Wanted(Tab tab, string url) => url == tab.Intent && Environment.TickCount64 < tab.IntentUntil;

    async void OnNewWindow(Tab tab, CoreWebView2NewWindowRequestedEventArgs e)
    {
        using var deferral = e.GetDeferral();
        e.Handled = true;
        try
        {
            var url = e.Uri;
            var web = Sites.IsWeb(url);
            var allowed = PopupsAllowed(tab, Sites.Host(tab.Url));
            var intended = Wanted(tab, url);
            var open = allowed || e.IsUserInitiated && web && (intended || Sites.IsLogin(url) || Sites.Site(url) == Sites.Site(tab.Url));
            if (open && web && !allowed && !intended && Protected(tab)) open = !IsAd(url);
            if (!open)
            {
                if (web) tab.BlockedPopup = url;
                tab.Blocked++;
                shell.Send(new() { ["type"] = "popup", ["tab"] = tab.Id, ["host"] = Sites.Host(url), ["canOpen"] = web });
                Changed();
                return;
            }
            var created = new Tab { Url = web ? url : "", Loading = true, Opener = tab, Private = tab.Private };
            tabs.Insert(Behind(tab), created);
            await Ensure(created, false);
            e.NewWindow = created.Core;
            // Mittelklick und Strg+Klick öffnen im Hintergrund.
            if (!(intended && tab.IntentBackground)) await Activate(created);
            Changed();
        }
        catch (Exception x) when (x is ObjectDisposedException or InvalidOperationException or System.Runtime.InteropServices.COMException) { }
    }

    public void OpenBlockedPopup(Tab tab)
    {
        if (tab.BlockedPopup.Length == 0) return;
        _ = Open(tab.BlockedPopup, true, tab);
        tab.BlockedPopup = "";
        Changed();
    }

    // ---------- Rechtsklick und Zoom ----------
    void AddMenu(Tab tab, CoreWebView2ContextMenuRequestedEventArgs e)
    {
        var place = 0;
        void Add(string label, Action run)
        {
            var item = environment.CreateContextMenuItem(label.Replace("&", "&&"), null, CoreWebView2ContextMenuItemKind.Command);
            // Erst nach dem Ereignis ausführen, wie bei den Tasten.
            item.CustomItemSelected += (_, _) => owner.BeginInvoke(run);
            e.MenuItems.Insert(place++, item);
        }
        var target = e.ContextMenuTarget;
        if (target.HasLinkUri && Sites.IsWeb(target.LinkUri))
        {
            var link = target.LinkUri;
            Add("Link in neuem Tab öffnen", () => _ = Open(link, false, tab));
            if (!tab.Private) Add("Link privat öffnen", () => _ = Open(link, true, tab, hidden: true));
        }
        if (target.HasSelection && string.Join(' ', target.SelectionText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)) is { Length: > 0 } text)
            Add($"Nach „{(text.Length > 30 ? text[..30] + "…" : text)}“ suchen", () => _ = Open(Sites.Search(text, store.Settings.Search), true, tab));
        if (place > 0 && e.MenuItems.Count > place) e.MenuItems.Insert(place, environment.CreateContextMenuItem("", null, CoreWebView2ContextMenuItemKind.Separator));
    }

    static readonly double[] ZoomSteps = [.25, .33, .5, .67, .75, .8, .9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
    Dictionary<string, double> Zooms(Tab tab) => tab.Private ? privateZoom : store.Settings.Zoom;

    /// <summary>by: 1 größer, -1 kleiner, 0 zurück auf 100 %.</summary>
    public void ZoomBy(Tab tab, int by)
    {
        if (tab.View == null || tab.Player) return;
        KeepZoom(tab, by == 0 ? 1 : by > 0 ? ZoomSteps.FirstOrDefault(z => z > tab.Zoom + .01, 5) : ZoomSteps.LastOrDefault(z => z < tab.Zoom - .01, .25));
        ShowZoom(tab);
    }

    /// <summary>Strg+Mausrad ändert den Zoom direkt in WebView2. Beim Laden setzt WebView2 ihn selbst zurück, das zählt nicht.</summary>
    void OnZoom(Tab tab, WebView2 view)
    {
        if (tab.Player || tab.Loading || Math.Abs(view.ZoomFactor - tab.Zoom) < .005) return;
        KeepZoom(tab, view.ZoomFactor);
    }

    void KeepZoom(Tab tab, double zoom)
    {
        tab.Zoom = zoom;
        if (Sites.Host(tab.Url) is { Length: > 0 } host)
        {
            if (Math.Abs(zoom - 1) < .005) Zooms(tab).Remove(host); else Zooms(tab)[host] = zoom;
            if (!tab.Private) store.SettingsChanged();
            foreach (var t in tabs.Where(t => t != tab && t.Private == tab.Private && string.Equals(Sites.Host(t.Url), host, StringComparison.OrdinalIgnoreCase))) ShowZoom(t);
        }
        Changed();
    }

    void ShowZoom(Tab tab)
    {
        if (tab.Player || tab.View is not { CoreWebView2: not null } view) return;
        tab.Zoom = Math.Clamp(Zooms(tab).GetValueOrDefault(Sites.Host(view.CoreWebView2.Source), 1), .25, 5);
        if (Math.Abs(view.ZoomFactor - tab.Zoom) >= .005) view.ZoomFactor = tab.Zoom;
        Changed();
    }

    // ---------- Videoerkennung ----------
    public MediaHeaders HeadersFor(Tab tab, string url) =>
        tab.Media.TryGetValue(url.Split('#')[0], out var h) ? h : new(tab.Url, "", tab.Core?.Settings.UserAgent ?? "");

    void Report(Tab tab, string url, string source, string mime, string body, double size, bool element, bool drm, string frame, string? final = null)
    {
        shell.Send(new()
        {
            ["type"] = "media", ["tab"] = tab.Id,
            ["report"] = new JsonObject { ["url"] = url, ["finalUrl"] = final, ["source"] = source, ["mime"] = mime, ["body"] = body, ["size"] = size, ["element"] = element, ["drm"] = drm, ["frame"] = frame, ["page"] = tab.Url }
        });
    }

    async void OnResponse(Tab tab, CoreWebView2WebResourceResponseReceivedEventArgs e)
    {
        try
        {
            var url = e.Request.Uri;
            if (e.Response.StatusCode is not (200 or 206) || !Sites.IsWeb(url)) return;
            var headers = e.Response.Headers;
            string Get(string name) => headers.Contains(name) ? headers.GetHeader(name) : "";
            var mime = Get("Content-Type");
            var path = url.Split('?', '#')[0];
            bool Ends(params string[] list) => list.Any(x => path.EndsWith(x, StringComparison.OrdinalIgnoreCase));
            var manifest = mime.Contains("mpegurl", StringComparison.OrdinalIgnoreCase) || mime.Contains("dash+xml", StringComparison.OrdinalIgnoreCase) || Ends(".m3u8", ".mpd");
            var file = !manifest && !Ends(".ts", ".m4s", ".cmfv", ".cmfa") && (Ends(".mp4", ".webm", ".m4v", ".mkv", ".mov") || mime.StartsWith("video/") && !mime.Contains("mp2t") && !mime.Contains("iso.segment"));
            if (!manifest && !file) return;
            var request = e.Request.Headers;
            string Asked(string name) => request.Contains(name) ? request.GetHeader(name) : "";
            if (tab.Media.Count < 500) tab.Media[url.Split('#')[0]] = new(Asked("Referer"), Asked("Origin"), Asked("User-Agent"));
            var total = Get("Content-Range").Split('/') is { Length: 2 } range ? range[1] : Get("Content-Length");
            var body = "";
            if (manifest)
            {
                using var content = await e.Response.GetContentAsync();
                if (content != null)
                {
                    using var reader = new StreamReader(content);
                    var buffer = new char[262144];
                    body = new string(buffer, 0, await reader.ReadBlockAsync(buffer));
                }
            }
            else if (!Ends(".mp4", ".webm", ".m4v", ".mkv", ".mov") || (double.TryParse(total, out var n) && n < 200_000)) { if (!mime.StartsWith("video/") || total.Length == 0) return; }
            Report(tab, url, "network", mime, body, double.TryParse(total, out var size) ? size : 0, false, false, Asked("Referer"));
        }
        catch (Exception x) when (x is ObjectDisposedException or InvalidOperationException or IOException or ArgumentException or System.Runtime.InteropServices.COMException) { }
    }

    void OnScript(Tab tab, CoreWebView2WebMessageReceivedEventArgs e, Func<string, Task<string>> execute, string document)
    {
        // Diese Nachrichten kann jede Webseite fälschen. Sie füllen nur Listen und werden vor jeder Nutzung geprüft.
        try
        {
            if (JsonNode.Parse(e.WebMessageAsJson) is not JsonObject m || m["d"] is not JsonObject d) return;
            string Text(string name, int max) => d[name]?.GetValue<string>() is { } v ? v.Length > max ? v[..max] : v : "";
            switch (m["neurave"]?.GetValue<string>())
            {
                case "media":
                    var url = Text("url", 8192);
                    if (!Sites.IsWeb(url)) return;
                    var origin = Uri.TryCreate(document, UriKind.Absolute, out var u) && u.Scheme is "http" or "https" ? u.GetLeftPart(UriPartial.Authority) : "";
                    if (tab.Media.Count < 500) tab.Media.TryAdd(url.Split('#')[0], new(origin.Length > 0 ? origin + "/" : "", "", tab.Core?.Settings.UserAgent ?? ""));
                    Report(tab, url, Text("source", 20), Text("mime", 200), Text("body", 262144), d["size"]?.GetValue<double>() ?? 0, d["element"]?.GetValue<bool>() == true, d["drm"]?.GetValue<bool>() == true, document);
                    break;
                case "drm": shell.Send(new() { ["type"] = "drm", ["tab"] = tab.Id }); break;
                case "intent": (tab.Intent, tab.IntentUntil, tab.IntentBackground) = (Text("url", 8192), Environment.TickCount64 + 2000, d["background"]?.GetValue<bool>() == true); break;
                case "dom":
                    if (Protected(tab)) _ = Late();
                    async Task Late() { if ((await shell.Cosmetics(document, d)).styles is { Length: > 0 } styles) await Run([Sheet(styles)], execute); }
                    break;
            }
        }
        catch (Exception x) when (x is InvalidOperationException or FormatException or JsonException) { }
    }

    /// <summary>Holt ein Manifest nach, von dem bisher nur die Adresse bekannt ist.</summary>
    public async Task FetchManifest(Tab tab, string url)
    {
        if (tab.Core is not { } core || tab.Manifests.Count > 40 || !tab.Media.ContainsKey(url) || !tab.Manifests.Add(url)) return;
        if (await media.Manifest(url, HeadersFor(tab, url), core.CookieManager) is { } m && tabs.Contains(tab) && tab.Manifests.Contains(url))
            Report(tab, url, "network", m.mime, m.body, 0, false, false, "", m.url);
    }

    void SetupPlayer(Tab tab, CoreWebView2 core)
    {
        core.Settings.AreDefaultContextMenusEnabled = false;
        shell.ServeFiles(core, e => media.Stream(core, e, Uri.UnescapeDataString(new Uri(e.Request.Uri).Query["?u=".Length..]), tab.Headers));
        core.NavigationStarting += (_, e) => { if (!e.Uri.StartsWith(Shell.Origin + "/player.html")) e.Cancel = true; };
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.WebMessageReceived += (_, e) =>
        {
            if (!e.Source.StartsWith(Shell.Origin + "/")) return;
            // Gibt dem Player den Klick aus der Videoliste weiter, sonst startet kein Video mit Ton.
            if (e.WebMessageAsJson == "\"play\"") _ = core.CallDevToolsProtocolMethodAsync("Runtime.evaluate", """{"expression":"video.play().catch(()=>{})","userGesture":true}""");
            else core.PostWebMessageAsJson(tab.Video!.ToJsonString());
        };
    }

    // ---------- Zustand ----------
    public event Action<Tab, CoreWebView2DownloadStartingEventArgs>? Downloading;
    public void Notice(string text) => shell.Send(new() { ["type"] = "notice", ["text"] = text });
    public void Changed() { if (!disposed) push.Start(); }

    public void PushState()
    {
        var list = new JsonArray();
        foreach (var t in tabs)
            list.Add(new JsonObject
            {
                ["id"] = t.Id, ["url"] = t.Player ? "" : t.Url, ["title"] = t.Title, ["icon"] = t.Icon, ["loading"] = t.Loading, ["blocked"] = t.Blocked, ["player"] = t.Player,
                ["back"] = t.Core?.CanGoBack == true, ["forward"] = t.Core?.CanGoForward == true, ["audible"] = t.Audible, ["muted"] = t.Muted,
                ["popup"] = t.BlockedPopup.Length > 0, ["asleep"] = t.View == null && t.Url.Length > 0,
                ["pinned"] = t.Pinned, ["private"] = t.Private, ["zoom"] = Math.Round(t.Zoom * 100)
            });
        owner.Text = Active is { Title.Length: > 0 } named ? named.Title + " – Neurave Browser" : "Neurave Browser";
        var url = Active is { Player: false } a ? a.Url : "";
        var host = Sites.Host(url);
        shell.Send(new()
        {
            ["type"] = "state", ["tabs"] = list, ["active"] = Active?.Id, ["bookmarked"] = store.IsBookmarked(url), ["dns"] = proxy.Mode, ["maximized"] = owner is Form { WindowState: FormWindowState.Maximized },
            ["ads"] = Active == null || !AdsAllowed(Active, host), ["popups"] = Active != null && PopupsAllowed(Active, host)
        });
        var saved = tabs.Where(t => !t.Player && !t.Private && Sites.IsWeb(t.Url)).ToList();
        store.SetSession(new() { Tabs = [.. saved.Select(t => new SavedTab(t.Url, t.Title, t.Pinned))], Active = Active == null ? 0 : Math.Max(0, saved.IndexOf(Active)), Window = store.Session.Window, Maximized = store.Session.Maximized });
    }

    /// <summary>Der Browserkern ist abgestürzt. Die Tabs nicht mehr anfassen, sonst folgt eine Ausnahme auf die andere.</summary>
    public void Freeze() { disposed = true; push.Stop(); sleep.Stop(); }

    public void ApplySettings()
    {
        foreach (var t in tabs)
            if (t.Core is { } core) core.Settings.IsPasswordAutosaveEnabled = core.Settings.IsGeneralAutofillEnabled = store.Settings.SavePasswords && !t.Private;
    }

    public void Dispose()
    {
        disposed = true;
        push.Dispose(); sleep.Dispose();
        foreach (var t in tabs) t.View?.Dispose();
        media.Dispose();
    }
}
