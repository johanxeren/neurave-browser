using System.Diagnostics;
using System.Net.Sockets;
using System.Text.Json.Nodes;
using System.Web;
using Microsoft.Web.WebView2.Core;

namespace NeuraveBrowser;

/// <summary>Alle Downloads dieser Sitzung: Dateien von Seiten und gespeicherte Videos.</summary>
internal sealed class Downloads
{
    enum State { Running, Paused, Done, Failed }

    sealed class Item
    {
        public readonly string Id = Guid.NewGuid().ToString("N")[..8];
        public string Path = "", Url = "", Kind = "", Error = "";
        public State State;
        public long Received, Total;
        public double Part;
        public int Height;
        public MediaHeaders Headers = new("", "", "");
        public CoreWebView2DownloadOperation? Page;
        /// <summary>Cookies des Tabs, aus dem das Video stammt. Private Tabs haben eigene.</summary>
        public CoreWebView2CookieManager? Cookies;
        public FileStream? File;
        public CancellationTokenSource? Stop;
        public string Partial => Path + ".teil";
    }

    readonly Shell shell;
    readonly MediaClient media;
    readonly CoreWebView2 core;
    readonly Action<string> notice;
    readonly List<Item> items = [];
    readonly System.Windows.Forms.Timer timer = new() { Interval = 400 };
    /// <summary>Im Selbsttest ein eigener Ordner, sonst der Download-Ordner von Windows.</summary>
    public string? Folder;

    public Downloads(Shell shell, MediaClient media, Action<string> notice)
    {
        (this.shell, this.media, this.notice) = (shell, media, notice);
        core = shell.View.CoreWebView2;
        shell.Route = Serve;
        timer.Tick += (_, _) => Push();
    }

    public bool Active => items.Any(i => i.State == State.Running);
    string Target => Folder ?? core.Profile.DefaultDownloadFolderPath;

    string Free(string path)
    {
        var free = path;
        for (var n = 1; File.Exists(free) || File.Exists(free + ".teil") || items.Any(i => i.State is State.Running or State.Paused && i.Path == free); n++)
            free = Path.Combine(Path.GetDirectoryName(path)!, $"{Path.GetFileNameWithoutExtension(path)} ({n}){Path.GetExtension(path)}");
        return free;
    }

    // ---------- Dateien, die eine Seite anbietet ----------
    public void FromPage(CoreWebView2DownloadStartingEventArgs e)
    {
        e.Handled = true;
        var path = Free(Path.Combine(Folder ?? Path.GetDirectoryName(e.ResultFilePath)!, Path.GetFileName(e.ResultFilePath)));
        e.ResultFilePath = path;
        var item = new Item { Path = path, Url = e.DownloadOperation.Uri, Page = e.DownloadOperation };
        items.Insert(0, item);
        e.DownloadOperation.StateChanged += (_, _) => Push();
        Push();
        notice("Download gestartet: " + Path.GetFileName(path));
    }

    // ---------- Erkannte Videos ----------
    /// <summary>kind: file, hls oder dash. Manifeste packt ein Worker der Oberfläche zu einer MP4-Datei zusammen.</summary>
    public void SaveVideo(string url, string kind, string title, int height, MediaHeaders headers, CoreWebView2CookieManager? cookies = null)
    {
        var ending = kind == "file" && Path.GetExtension(new Uri(url).AbsolutePath).ToLowerInvariant() is ".webm" or ".mkv" or ".mov" or ".m4v" ? Path.GetExtension(new Uri(url).AbsolutePath).ToLowerInvariant() : ".mp4";
        var name = string.Concat(title.Select(c => c < 32 || Path.GetInvalidFileNameChars().Contains(c) ? ' ' : c));
        name = string.Join(' ', name.Split(' ', StringSplitOptions.RemoveEmptyEntries));
        if (name.Length > 120) name = name[..120];
        name = name.Trim(' ', '.');
        var item = new Item { Url = url, Kind = kind, Height = height, Headers = headers, Cookies = cookies, Path = Free(Path.Combine(Target, (name.Length > 0 ? name : "Video") + ending)) };
        items.Insert(0, item);
        notice("Video wird gespeichert: " + Path.GetFileName(item.Path));
        Start(item);
    }

    void Start(Item item)
    {
        (item.State, item.Error, item.Received, item.Total, item.Part) = (State.Running, "", 0, 0, 0);
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(item.Path)!);
            item.File = new(item.Partial, FileMode.Create, FileAccess.ReadWrite, FileShare.Read);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Finish(item, "disk"); return; }
        item.Stop = new();
        if (item.Kind == "file") _ = SaveFile(item, item.Stop.Token);
        else shell.Send(new() { ["type"] = "save", ["id"] = item.Id, ["url"] = item.Url, ["kind"] = item.Kind, ["height"] = item.Height });
        Push();
    }

    async Task SaveFile(Item item, CancellationToken stop)
    {
        try
        {
            await media.Save(item.Url, item.Headers, item.File!, (received, total) => (item.Received, item.Total) = (received, total), item.Cookies ?? core.CookieManager, stop);
            Finish(item, "");
        }
        catch (Exception) when (stop.IsCancellationRequested) { }
        catch (HttpRequestException e) { Finish(item, e.StatusCode is { } status && (int)status is >= 400 and < 500 ? "expired" : "network"); }
        catch (Exception e) when (e is IOException or OperationCanceledException) { Finish(item, e is OperationCanceledException or HttpIOException or { InnerException: SocketException } ? "network" : "disk"); }
        catch (Exception) { Finish(item, "network"); }
    }

    /// <summary>Netz und Datei für den Worker: /load holt ein Segment, /write schreibt ein Stück der fertigen Datei.</summary>
    async Task Serve(CoreWebView2WebResourceRequestedEventArgs e)
    {
        var uri = new Uri(e.Request.Uri);
        var query = HttpUtility.ParseQueryString(uri.Query);
        CoreWebView2WebResourceResponse Answer(int status) => core.Environment.CreateWebResourceResponse(null, status, status == 200 ? "OK" : "Fehler", "");
        if (items.Find(i => i.Id == query["id"] && i.State == State.Running) is not { File: { } file } item) { e.Response = Answer(404); return; }
        if (uri.AbsolutePath == "/load") { await media.Stream(core, e, query["u"] ?? "", item.Headers, item.Cookies); return; }
        try
        {
            using var data = new MemoryStream();
            e.Request.Content.CopyTo(data);
            file.Position = long.Parse(query["at"]!);
            await file.WriteAsync(data.GetBuffer().AsMemory(0, (int)data.Length));
            item.Received = file.Length;
            e.Response = Answer(200);
        }
        catch (Exception x) when (x is IOException or ObjectDisposedException or FormatException or NullReferenceException) { e.Response = Answer(507); }
    }

    public void Progress(string id, double part) { if (items.Find(i => i.Id == id) is { State: State.Running } item) item.Part = part; }
    public void Saved(string id, string error) { if (items.Find(i => i.Id == id) is { State: State.Running } item) Finish(item, error); }

    /// <summary>Die Oberfläche wurde neu geladen. Ihre Worker gibt es nicht mehr.</summary>
    public void Interrupted() { foreach (var item in items.Where(i => i is { State: State.Running, Kind: "hls" or "dash" }).ToList()) Finish(item, "network"); }

    void Finish(Item item, string error)
    {
        item.File?.Dispose();
        item.File = null;
        (item.State, item.Error) = (error == "" ? State.Done : State.Failed, error);
        try
        {
            if (error == "") { item.Received = new FileInfo(item.Partial).Length; File.Move(item.Partial, item.Path); }
            else File.Delete(item.Partial);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { if (error == "") (item.State, item.Error) = (State.Failed, "disk"); }
        Push();
    }

    // ---------- Liste ----------
    public void Act(string id, string action)
    {
        if (action == "folder") { Process.Start("explorer.exe", $"\"{Target}\""); return; }
        if (items.Find(i => i.Id == id) is not { } item) return;
        switch (action)
        {
            case "resume" when item.Page != null: item.Page.Resume(); break;
            case "resume": item.Path = Free(item.Path); Start(item); break;
            case "cancel" when item.Page != null: item.Page.Cancel(); break;
            case "cancel": Cancel(item); break;
            case "remove":
                // Ein angehaltener Download würde sonst unsichtbar weiterbestehen und seine Teildatei liegen lassen.
                if (item is { Page: { } page, State: State.Paused }) page.Cancel();
                items.Remove(item);
                break;
            case "show": if (File.Exists(item.Path)) Process.Start("explorer.exe", $"/select,\"{item.Path}\""); else notice("Die Datei liegt nicht mehr dort."); break;
        }
        Push();
    }

    void Cancel(Item item)
    {
        if (item.State != State.Running) return;
        item.Stop?.Cancel();
        shell.Send(new() { ["type"] = "save.stop", ["id"] = item.Id });
        Finish(item, "stopped");
    }

    public void CancelAll() { foreach (var item in items.Where(i => i.Page == null).ToList()) Cancel(item); }

    public void Push()
    {
        foreach (var item in items)
            if (item.Page is { } page && item.State is State.Running or State.Paused)
                try { (item.Received, item.Total, item.State) = (page.BytesReceived, (long)(page.TotalBytesToReceive ?? 0),
                    page.State switch { CoreWebView2DownloadState.InProgress => State.Running, CoreWebView2DownloadState.Completed => State.Done, _ => page.CanResume ? State.Paused : State.Failed }); }
                catch (Exception x) when (x is InvalidOperationException or System.Runtime.InteropServices.COMException) { item.State = State.Failed; }
        timer.Enabled = Active;
        shell.Send(new()
        {
            ["type"] = "downloads",
            ["items"] = new JsonArray([.. items.Select(i => new JsonObject
            {
                ["id"] = i.Id, ["name"] = Path.GetFileName(i.Path), ["host"] = Sites.Host(i.Url), ["received"] = i.Received, ["total"] = i.Total, ["video"] = i.Page == null, ["error"] = i.Error,
                ["part"] = i.Total > 0 ? Math.Min(1, (double)i.Received / i.Total) : i.Part, ["state"] = i.State.ToString().ToLowerInvariant()
            })])
        });
    }
}
