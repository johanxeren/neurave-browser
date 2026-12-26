using System.Diagnostics;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Web;
using Microsoft.Web.WebView2.Core;

namespace NeuraveBrowser;

/// <summary>Alle Downloads: Dateien von Seiten und gespeicherte Videos. Videos lassen sich anhalten und überstehen Netzausfall und Neustart.</summary>
internal sealed class Downloads
{
    /// <summary>Queued wartet auf einen freien Platz, Waiting auf die Verbindung. Beide gehen von selbst weiter, Paused nicht.</summary>
    enum State { Queued, Running, Waiting, Paused, Done, Failed }
    const int Parallel = 3, Patience = 20;
    static readonly string[] Playable = [".mp4", ".m4v", ".webm", ".mkv", ".mov", ".m4a", ".mp3", ".wav"];

    sealed class Item
    {
        public string Id = Guid.NewGuid().ToString("N")[..8];
        /// <summary>file, hls und dash lädt der Browser selbst, page lädt WebView2.</summary>
        public string Path = "", Url = "", Kind = "", Error = "";
        /// <summary>Zielformat (mp4, mkv, m4a, mp3, wav). Leer: Datei so, wie sie ist.</summary>
        public string Format = "", Audio = "", Title = "";
        public State State;
        public MediaClient.Progress File = new();
        public double Part;
        public int Height;
        public MediaHeaders Headers = new("", "", "");
        public bool Private;
        /// <summary>Cookies des Tabs, aus dem der Download stammt. Private Tabs haben eigene.</summary>
        public CoreWebView2CookieManager? Cookies;
        public CoreWebView2DownloadOperation? Page;

        /// <summary>Neu bei jedem Start. Nachzügler eines angehaltenen Laufs erkennt man daran.</summary>
        public string Run = "";
        public FileStream? Output;
        public CancellationTokenSource? Stop;
        /// <summary>Schon geladene Stücke eines Manifests, mit der Größe der Datei, aus der sie stammen.</summary>
        public Dictionary<string, long> Parts = [];
        public int Tries;
        public long NextTry;

        /// <summary>Die Quelle ist vollständig da, es fehlt nur noch das Umwandeln.</summary>
        public bool Fetched;
        public bool Converts => Kind == "file" && Format != "";
        public bool Packs => Kind is "hls" or "dash" || Converts && Fetched;
        public string Partial => Path + ".teil";
        public string Work => Path + ".teile";
        public string Source => System.IO.Path.Combine(Work, "quelle");

        public long Traffic, LastBytes;
        public double Speed, Pace, LastPart;
        public double Share => !Packs && File.Total > 0 ? Math.Min(1, (double)File.Received / File.Total) : Part;
    }

    readonly Shell shell;
    readonly MediaClient media;
    readonly Store store;
    readonly CoreWebView2 core;
    readonly Action<string> notice;
    readonly IWin32Window window;
    readonly List<Item> items = [];
    readonly System.Windows.Forms.Timer timer = new() { Interval = 400 };
    long measured;
    bool awake, closed;
    /// <summary>Im Selbsttest ein eigener Ordner, sonst der gewählte Download-Ordner.</summary>
    public string? Folder;

    public Downloads(Shell shell, MediaClient media, Store store, Action<string> notice, IWin32Window window)
    {
        (this.shell, this.media, this.store, this.notice, this.window) = (shell, media, store, notice, window);
        core = shell.View.CoreWebView2;
        shell.Route = Serve;
        timer.Tick += (_, _) => Tick();
        NetworkChange.NetworkAddressChanged += Reconnected;
        foreach (var s in store.Downloads)
            if (Enum.TryParse<State>(s.State, out var state))
                items.Add(new()
                {
                    Id = s.Id, Path = s.Path, Url = s.Url, Kind = s.Kind, State = state, Format = s.Format, Audio = s.Audio, Title = s.Title, Error = s.Error, Height = s.Height,
                    Headers = new(s.Referer, s.Origin, s.UserAgent), Fetched = s.Fetched, File = new() { Received = s.Received, Total = s.Total, Tag = s.Tag }
                });
    }

    static bool Busy(Item i) => i.State is State.Running or State.Queued or State.Waiting;
    public bool Active => items.Any(Busy);
    /// <summary>Alles, was gerade läuft, geht nach einem Neustart weiter.</summary>
    public bool Lasting => items.Where(Busy).All(i => i is { Page: null, Private: false });
    string Target => Folder ?? core.Profile.DefaultDownloadFolderPath;

    string Free(string path, Item? self = null)
    {
        var free = path;
        for (var n = 1; File.Exists(free) || free != self?.Path && (File.Exists(free + ".teil") || Directory.Exists(free + ".teile")) || items.Any(i => i != self && i.State != State.Done && i.State != State.Failed && i.Path.Equals(free, StringComparison.OrdinalIgnoreCase)); n++)
            free = Path.Combine(Path.GetDirectoryName(path)!, $"{Path.GetFileNameWithoutExtension(path)} ({n}){Path.GetExtension(path)}");
        return free;
    }

    // ---------- Dateien, die eine Seite anbietet ----------
    public void FromPage(Tab tab, CoreWebView2DownloadStartingEventArgs e)
    {
        e.Handled = true;
        var path = Free(Path.Combine(Target, Path.GetFileName(e.ResultFilePath)));
        e.ResultFilePath = path;
        var item = new Item { Path = path, Url = e.DownloadOperation.Uri, Kind = "page", State = State.Running, Page = e.DownloadOperation, Private = tab.Private, Cookies = tab.Private ? tab.Core?.CookieManager : null, Headers = new(tab.Url, "", tab.Core?.Settings.UserAgent ?? "") };
        items.Insert(0, item);
        e.DownloadOperation.StateChanged += (_, _) => { Read(item, true); Push(); };
        Push();
        notice("Download gestartet: " + Path.GetFileName(path));
    }

    /// <summary>Übernimmt den Stand von WebView2. Reißt nur die Verbindung ab, geht es von selbst weiter.</summary>
    void Read(Item item, bool changed = false)
    {
        if (item.Page is not { } page || !Busy(item) && item.State != State.Paused) return;
        try
        {
            if (page.BytesReceived > item.File.Received) item.Tries = 0;
            (item.File.Received, item.File.Total) = (page.BytesReceived, (long)(page.TotalBytesToReceive ?? 0));
            if (page.State == CoreWebView2DownloadState.InProgress) (item.State, item.Error) = (State.Running, "");
            else if (page.State == CoreWebView2DownloadState.Completed) (item.State, item.Error) = (State.Done, "");
            // Kurz nach dem Fortsetzen meldet WebView2 womöglich noch den alten Abbruch.
            else if (item.State == State.Running && (changed || Environment.TickCount64 > item.NextTry))
            {
                var reason = page.InterruptReason;
                item.Error = reason switch
                {
                    CoreWebView2DownloadInterruptReason.UserPaused => "",
                    CoreWebView2DownloadInterruptReason.UserCanceled or CoreWebView2DownloadInterruptReason.UserShutdown => "stopped",
                    CoreWebView2DownloadInterruptReason.FileMalicious or CoreWebView2DownloadInterruptReason.FileBlockedByPolicy or CoreWebView2DownloadInterruptReason.FileSecurityCheckFailed => "blocked",
                    CoreWebView2DownloadInterruptReason.ServerUnauthorized or CoreWebView2DownloadInterruptReason.ServerForbidden or CoreWebView2DownloadInterruptReason.ServerBadContent => "expired",
                    _ when reason.ToString().StartsWith("File") => "disk",
                    _ => "network"
                };
                item.State = page.CanResume ? State.Paused : State.Failed;
                if (page.CanResume && item.Error == "network") Later(item);
            }
        }
        catch (Exception x) when (x is InvalidOperationException or COMException) { (item.State, item.Error) = (State.Failed, "stopped"); }
    }

    // ---------- Erkannte Videos ----------
    /// <summary>kind: file, hls oder dash. Manifeste und andere Formate packt ein Worker der Oberfläche zusammen.</summary>
    public void SaveVideo(string url, string kind, string title, int height, string format, string audio, MediaHeaders headers, bool isPrivate, CoreWebView2CookieManager? cookies = null)
    {
        if (kind is not ("file" or "hls" or "dash")) return;
        if (format is not ("mp4" or "mkv" or "m4a" or "mp3" or "wav")) format = kind == "file" ? "" : "mp4";
        var own = Path.GetExtension(new Uri(url).AbsolutePath).ToLowerInvariant();
        if (own is not (".webm" or ".mkv" or ".mov" or ".m4v")) own = ".mp4";
        if (kind == "file" && own == "." + format) format = "";
        var name = string.Concat(title.Select(c => c < 32 || Path.GetInvalidFileNameChars().Contains(c) ? ' ' : c));
        name = string.Join(' ', name.Split(' ', StringSplitOptions.RemoveEmptyEntries));
        if (name.Length > 120) name = name[..120];
        name = name.Trim(' ', '.');
        // Gerätenamen wie CON oder COM1 nimmt Windows nicht als Dateinamen.
        if (name.Length == 0 || System.Text.RegularExpressions.Regex.IsMatch(name, @"^(con|prn|aux|nul|com\d|lpt\d)(\.|$)", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) name = ("Video " + name).Trim();
        var item = new Item
        {
            Url = url, Kind = kind, Format = format, Audio = audio, Title = title, Height = height, Headers = headers, Private = isPrivate, Cookies = cookies,
            Path = Free(Path.Combine(Target, name + (format == "" ? own : "." + format)))
        };
        items.Insert(0, item);
        Pump();
        notice((item.State == State.Queued ? "In der Warteschlange: " : format is "m4a" or "mp3" or "wav" ? "Ton wird gespeichert: " : "Video wird gespeichert: ") + Path.GetFileName(item.Path));
    }

    /// <summary>Startet wartende Downloads, der älteste zuerst, solange Plätze frei sind.</summary>
    void Pump()
    {
        while (items.Count(i => i is { State: State.Running, Page: null }) < Parallel && items.FindLast(i => i.State == State.Queued) is { } next) Start(next);
        Push();
    }

    void Start(Item item)
    {
        (item.State, item.Error, item.Part) = (State.Running, "", 0);
        item.Run = Guid.NewGuid().ToString("N");
        item.Stop = new();
        item.File.AllowPage = item.Kind == "file" && Path.GetExtension(item.Path).ToLowerInvariant() is ".htm" or ".html";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(item.Path)!);
            if (item.Converts && item.Fetched && !File.Exists(item.Source)) item.Fetched = false;
            if (item.Packs || item.Converts) Directory.CreateDirectory(item.Work).Attributes |= FileAttributes.Hidden;
            if (item.Kind != "file") item.Parts = Known(item.Work);
            item.Output = new(item.Converts && !item.Fetched ? item.Source : item.Partial, item.Packs ? FileMode.Create : FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read);
            item.File.Received = item.Packs ? 0 : item.Output.Length;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Finish(item, "disk"); return; }
        item.LastBytes = Bytes(item);
        (item.LastPart, item.Speed, item.Pace) = (item.Share, 0, 0);
        if (item.Packs) shell.Send(new() { ["type"] = "save", ["id"] = item.Run, ["url"] = item.Url, ["kind"] = item.Kind, ["height"] = item.Height, ["format"] = item.Format, ["audio"] = item.Audio, ["title"] = item.Title });
        else _ = SaveFile(item, item.Run, item.Output!, item.Stop.Token);
    }

    async Task SaveFile(Item item, string run, FileStream file, CancellationToken stop)
    {
        string error;
        var had = file.Length;
        try { await media.Save(item.Url, item.Headers, file, item.File, item.Cookies ?? (item.Private ? null : core.CookieManager), stop); error = ""; }
        catch (Exception) when (stop.IsCancellationRequested) { return; }
        catch (Exception e) when (MediaClient.Passing(e)) { error = "network"; }
        catch (HttpRequestException) { error = "expired"; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { error = "disk"; }
        catch (Exception) { error = "network"; }
        if (item.Run != run || item.State != State.Running) return;
        if (file.Length > had) item.Tries = 0;
        if (error == "" && item.Converts)
        {
            Halt(item);
            item.Fetched = true;
            Start(item);
            Push();
        }
        else Finish(item, error);
    }

    // ---------- Netz und Datei für den Worker ----------
    static string Key(string url, string range) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(range + "|" + url)))[..40];

    /// <summary>Dateinamen der Stücke: Schlüssel, Strich, Gesamtgröße.</summary>
    static Dictionary<string, long> Known(string folder)
    {
        var found = new Dictionary<string, long>();
        foreach (var file in Directory.EnumerateFiles(folder))
            if (Path.GetFileName(file).Split('-') is [{ Length: 40 } key, var size] && long.TryParse(size, out var total)) found[key] = total;
        return found;
    }

    /// <summary>/load holt ein Segment, aus dem Netz oder von einem früheren Lauf. /write schreibt ein Stück der fertigen Datei.</summary>
    async Task Serve(CoreWebView2WebResourceRequestedEventArgs e)
    {
        var uri = new Uri(e.Request.Uri);
        var query = HttpUtility.ParseQueryString(uri.Query);
        CoreWebView2WebResourceResponse Answer(int status) => core.Environment.CreateWebResourceResponse(null, status, status == 200 ? "OK" : "Fehler", "");
        if (items.Find(i => i.Run == query["id"] && i.State == State.Running) is not { Output: { } file } item) { e.Response = Answer(404); return; }
        if (uri.AbsolutePath == "/load")
        {
            var range = e.Request.Headers.Contains("Range") ? e.Request.Headers.GetHeader("Range") : "";
            if (item.Kind == "file") { e.Response = await Piece(item.Source, range) ?? Answer(507); return; }
            var url = query["u"] ?? "";
            var key = Key(url, range);
            if (query["keep"] == null) { await media.Stream(core, e, url, item.Headers, item.Cookies); return; }
            if (item.Parts.TryGetValue(key, out var size) && await Piece(Path.Combine(item.Work, key + "-" + size), "", range, size) is { } known) { e.Response = known; return; }
            await media.Stream(core, e, url, item.Headers, item.Cookies, (status, total, body) =>
            {
                if (status != (range == "" ? 200 : 206)) return;
                item.Traffic += body.Length;
                item.Tries = 0;
                Keep(item, key, total, body);
            });
            return;
        }
        try
        {
            using var data = new MemoryStream();
            e.Request.Content.CopyTo(data);
            file.Position = long.Parse(query["at"]!);
            await file.WriteAsync(data.GetBuffer().AsMemory(0, (int)data.Length));
            item.File.Received = file.Length;
            e.Response = Answer(200);
        }
        catch (Exception x) when (x is IOException or ObjectDisposedException or FormatException or ArgumentNullException or NullReferenceException) { e.Response = Answer(507); }
    }

    /// <summary>Ein Bereich einer Datei auf der Platte. shown und total: die Angaben, unter denen ein aufgehobenes Stück einst kam.</summary>
    async Task<CoreWebView2WebResourceResponse?> Piece(string path, string range, string shown = "", long total = 0)
    {
        try
        {
            await using var source = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16, true);
            long from = 0, to = source.Length;
            if (range.StartsWith("bytes=") && range[6..].Split('-') is [var a, var b] && long.TryParse(a, out from) && long.TryParse(b, out var last)) to = Math.Min(to, last + 1);
            var body = new byte[Math.Max(0, to - from)];
            source.Position = from;
            await source.ReadExactlyAsync(body);
            if (range != "") (shown, total) = (range, source.Length);
            var start = shown == "" ? 0 : long.Parse(shown["bytes=".Length..].Split('-')[0]);
            return core.Environment.CreateWebResourceResponse(new MemoryStream(body), shown == "" ? 200 : 206, "OK",
                $"Content-Type: application/octet-stream\r\nCache-Control: no-store\r\nContent-Length: {body.Length}" + (shown == "" ? "" : $"\r\nContent-Range: bytes {start}-{start + body.Length - 1}/{total}"));
        }
        catch (Exception x) when (x is IOException or UnauthorizedAccessException or FormatException) { return null; }
    }

    /// <summary>Hebt ein geladenes Stück auf. Klappt das nicht, etwa auf einer vollen Platte, wird es beim Fortsetzen eben neu geladen.</summary>
    static void Keep(Item item, string key, long total, MemoryStream body)
    {
        var path = Path.Combine(item.Work, key + "-" + total);
        try
        {
            using (var file = new FileStream(path + ".neu", FileMode.Create)) file.Write(body.GetBuffer(), 0, (int)body.Length);
            File.Move(path + ".neu", path, true);
            item.Parts[key] = total;
        }
        catch (Exception x) when (x is IOException or UnauthorizedAccessException) { }
    }

    public void Progress(string run, double part) { if (items.Find(i => i.Run == run) is { State: State.Running } item) item.Part = part; }
    public void Saved(string run, string error) { if (items.Find(i => i.Run == run) is { State: State.Running } item) Finish(item, error); }

    /// <summary>Die Oberfläche ist neu geladen oder gerade erst da. Ihre Worker gibt es nicht mehr, ihre Arbeit beginnt mit den vorhandenen Stücken neu.</summary>
    public void Restart()
    {
        foreach (var item in items.Where(i => i is { State: State.Running, Page: null, Packs: true })) { Halt(item); item.State = State.Queued; }
        Pump();
    }

    // ---------- Ende, Pause, neuer Versuch ----------
    void Halt(Item item)
    {
        item.Stop?.Cancel();
        if (item.Packs && item.Run != "") shell.Send(new() { ["type"] = "save.stop", ["id"] = item.Run });
        item.Run = "";
        item.Output?.Dispose();
        item.Output = null;
    }

    static void Discard(Item item)
    {
        if (item.Kind == "page") return;
        (item.Fetched, item.File, item.Parts) = (false, new(), []);
        try { File.Delete(item.Partial); if (Directory.Exists(item.Work)) Directory.Delete(item.Work, true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    void Finish(Item item, string error)
    {
        Halt(item);
        if (error == "")
            try
            {
                var size = new FileInfo(item.Partial).Length;
                var path = Free(item.Path, item);
                File.Move(item.Partial, path);
                try { if (Directory.Exists(item.Work)) Directory.Delete(item.Work, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
                (item.Path, item.File.Received, item.State) = (path, size, State.Done);
                // Wie bei jedem Browser: Windows soll wissen, dass die Datei aus dem Internet stammt.
                try { File.WriteAllText(path + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n"); } catch (Exception e) when (e is IOException or UnauthorizedAccessException or NotSupportedException or ArgumentException) { }
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { error = "disk"; }
        item.Error = error;
        if (error == "network") Later(item);
        else if (error == "disk") item.State = State.Paused; // Das Geladene bleibt, bis wieder Platz ist.
        else if (error != "") { item.State = State.Failed; Discard(item); }
        if (!closed) Pump();
    }

    /// <summary>Ohne Verbindung in wachsenden Abständen neu versuchen, nach etwa einer Viertelstunde anhalten.</summary>
    static void Later(Item item)
    {
        item.State = ++item.Tries > Patience ? State.Paused : State.Waiting;
        item.NextTry = Environment.TickCount64 + Math.Min(60, 5 << Math.Min(item.Tries - 1, 5)) * 1000;
    }

    void Reconnected(object? sender, EventArgs e)
    {
        try { shell.View.BeginInvoke(() => { foreach (var item in items) item.NextTry = Math.Min(item.NextTry, Environment.TickCount64 + 2000); }); }
        catch (InvalidOperationException) { }
    }

    void Tick()
    {
        var now = Environment.TickCount64;
        foreach (var item in items.Where(i => i.State == State.Waiting && i.NextTry <= now).ToList()) Continue(item);
        var time = (now - measured) / 1000.0;
        measured = now;
        if (time is > .1 and < 5)
            foreach (var item in items.Where(i => i.State == State.Running))
            {
                var (bytes, share) = (Bytes(item), item.Share);
                double Smooth(double old, double value) => old == 0 ? value : old + (value - old) * .12;
                item.Speed = Smooth(item.Speed, Math.Max(0, bytes - item.LastBytes) / time);
                item.Pace = Smooth(item.Pace, Math.Max(0, share - item.LastPart) / time);
                (item.LastBytes, item.LastPart) = (bytes, share);
            }
        Pump();
    }
    static long Bytes(Item item) => item.Packs ? item.Traffic : item.File.Received;

    void Continue(Item item)
    {
        if (item.Page is { } page)
        {
            (item.State, item.NextTry) = (State.Running, Environment.TickCount64 + 2000);
            try { page.Resume(); }
            catch (Exception x) when (x is InvalidOperationException or COMException) { (item.State, item.Error) = (State.Failed, "network"); }
            return;
        }
        // Was WebView2 nicht fortsetzen kann, lädt der Browser selbst noch einmal.
        if (item.Kind == "page") (item.Kind, item.File) = ("file", new());
        item.State = State.Queued;
    }

    // ---------- Liste ----------
    static bool CanOpen(Item i) => i.State == State.Done && Playable.Contains(Path.GetExtension(i.Path).ToLowerInvariant());
    static bool CanRetry(Item i) => i.State == State.Failed && i.Error is not ("blocked" or "encrypted" or "live" or "noaudio") && Sites.IsWeb(i.Url);

    public void Act(string id, string action)
    {
        switch (action)
        {
            case "folder": Process.Start("explorer.exe", $"\"{Target}\""); return;
            // Erst nach dieser Nachricht, sonst blockiert das Auswahlfenster die Oberfläche.
            case "choose": shell.View.BeginInvoke(Choose); return;
            case "clear": items.RemoveAll(i => i.State is State.Done or State.Failed); Push(); return;
        }
        if (items.Find(i => i.Id == id) is not { } item) return;
        switch (action)
        {
            case "pause" when item.Page is { } page && item.State == State.Running: page.Pause(); break;
            case "pause" when Busy(item):
                Halt(item);
                (item.State, item.Error) = (State.Paused, "");
                break;
            case "resume" when item.State is State.Paused or State.Waiting || CanRetry(item):
                item.Tries = 0;
                if (item.State == State.Failed) item.Page = null;
                Continue(item);
                break;
            case "cancel" when item.Page is { } page && Busy(item): page.Cancel(); (item.State, item.Error) = (State.Failed, "stopped"); break;
            case "cancel" when Busy(item): Finish(item, "stopped"); break;
            case "remove" when !Busy(item):
                // Ein angehaltener Download würde sonst unsichtbar weiterbestehen und seine Teildatei liegen lassen.
                if (item.State == State.Paused) { if (item.Page is { } page) page.Cancel(); else Discard(item); }
                items.Remove(item);
                break;
            case "show": if (File.Exists(item.Path)) Process.Start("explorer.exe", $"/select,\"{item.Path}\""); else notice("Die Datei liegt nicht mehr dort."); break;
            case "open" when CanOpen(item):
                if (!File.Exists(item.Path)) { notice("Die Datei liegt nicht mehr dort."); break; }
                try { Process.Start(new ProcessStartInfo(item.Path) { UseShellExecute = true }); }
                catch (System.ComponentModel.Win32Exception) { notice("Für diese Datei ist kein Programm eingerichtet."); }
                break;
        }
        Pump();
    }

    void Choose()
    {
        using var dialog = new FolderBrowserDialog { InitialDirectory = Target, Description = "Ordner für Downloads", UseDescriptionForTitle = true };
        if (dialog.ShowDialog(window) != DialogResult.OK) return;
        core.Profile.DefaultDownloadFolderPath = dialog.SelectedPath;
        Push();
    }

    /// <summary>Beim Schließen: Eigene Downloads merken, beim nächsten Start gehen sie weiter. Von privaten bleibt nichts.</summary>
    public void Suspend()
    {
        closed = true;
        timer.Stop();
        NetworkChange.NetworkAddressChanged -= Reconnected;
        foreach (var item in items.Where(i => i.Page == null && i.State != State.Done && i.State != State.Failed))
        {
            Halt(item);
            if (item.Private) Discard(item); else if (item.State != State.Paused) item.State = State.Queued;
        }
        foreach (var item in items.Where(i => i.Page != null && (Busy(i) || i.State == State.Paused))) (item.State, item.Error) = (State.Failed, "network");
        Remember();
        StayAwake(false);
    }

    void Remember() => store.SetDownloads([.. items.Where(i => !i.Private && (store.Settings.SaveHistory || i.State is not (State.Done or State.Failed))).Take(200).Select(i => new SavedDownload(i.Id, i.Path, i.Url, i.Kind,
        // Stürzt das Programm ab, geht Laufendes beim nächsten Start weiter. Was WebView2 lud, lässt sich nur neu beginnen.
        (i.Page != null && i.State is not (State.Done or State.Failed) ? State.Failed : i.State is State.Running or State.Waiting ? State.Queued : i.State).ToString())
    {
        Format = i.Format, Audio = i.Audio, Title = i.Title, Height = i.Height, Referer = i.Headers.Referer, Origin = i.Headers.Origin, UserAgent = i.Headers.UserAgent,
        Error = i.Page != null && Busy(i) ? "network" : Busy(i) ? "" : i.Error, Fetched = i.Fetched, Tag = i.File.Tag, Total = i.File.Total, Received = Busy(i) ? 0 : i.File.Received
    })]);

    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
    /// <summary>Der PC soll nicht mitten im Download einschlafen. Der Bildschirm darf ausgehen.</summary>
    void StayAwake(bool on)
    {
        if (on == awake) return;
        awake = on;
        SetThreadExecutionState(on ? 0x80000001 : 0x80000000);
    }

    public void Push()
    {
        foreach (var item in items) Read(item);
        if (Active && !timer.Enabled) measured = Environment.TickCount64;
        timer.Enabled = Active;
        StayAwake(items.Any(i => i.State == State.Running));
        Remember();
        shell.Send(new()
        {
            ["type"] = "downloads", ["folder"] = Target,
            ["items"] = new JsonArray([.. items.Select(i => new JsonObject
            {
                ["id"] = i.Id, ["name"] = Path.GetFileName(i.Path), ["host"] = Sites.Host(i.Url), ["received"] = i.File.Received, ["total"] = i.Packs ? 0 : i.File.Total, ["video"] = i.Kind != "page", ["error"] = i.Error,
                ["part"] = i.Share, ["state"] = i.State.ToString().ToLowerInvariant(), ["speed"] = i.State == State.Running ? Math.Round(i.Speed) : 0,
                ["left"] = i.State == State.Running && i.Pace > 1e-6 ? Math.Round((1 - i.Share) / i.Pace) : 0, ["converting"] = i.Converts && i.Fetched && i.State == State.Running, ["open"] = CanOpen(i), ["retry"] = CanRetry(i)
            })])
        });
    }
}
