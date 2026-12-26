using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace NeuraveBrowser;

/// <summary>Die Oberfläche (Tabs, Adressleiste, Seitenleiste) als lokale Webseite, dazu der Draht zum Werbeschutz-Worker.</summary>
internal sealed class Shell(string icons)
{
    public const string Origin = "https://browser.neurave.internal";
    const string Policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self' blob:; worker-src blob:; connect-src 'self' https://raw.githubusercontent.com";
    static readonly string Root = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "ui")) + Path.DirectorySeparatorChar;

    public WebView2 View { get; } = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(15, 16, 19) };
    /// <summary>Beantwortet /load und /write beim Speichern von Videos. Der MP3-Encoder ist WebAssembly, daher wasm-unsafe-eval.</summary>
    public Func<CoreWebView2WebResourceRequestedEventArgs, Task>? Route;
    public event Action<JsonObject>? Message;
    /// <summary>Der gemeinsame Prozess aller Ansichten ist weg. Danach hilft nur ein Neustart.</summary>
    public event Action? Crashed;
    /// <summary>Für den Selbsttest: alles, was an die Oberfläche geht.</summary>
    public event Action<JsonObject>? Sent;

    readonly ConcurrentDictionary<int, TaskCompletionSource<JsonObject?>> waiting = new();
    readonly TaskCompletionSource engine = new(TaskCreationOptions.RunContinuationsAsynchronously);
    int next;
    public bool EngineReady => engine.Task.IsCompleted;
    public string EngineStatus { get; private set; } = "loading";
    public long EngineUpdated { get; private set; }

    public async Task Start(CoreWebView2Environment environment)
    {
        await View.EnsureCoreWebView2Async(environment);
        var core = View.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsNonClientRegionSupportEnabled = true; // Fenster an der Tableiste ziehen
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.NavigationStarting += (_, e) => { if (!e.Uri.StartsWith(Origin + "/")) e.Cancel = true; };
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.ProcessFailed += (_, e) => { if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) core.Reload(); else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) Crashed?.Invoke(); };
        ServeFiles(core, e => Route?.Invoke(e) ?? Task.CompletedTask);
        core.WebMessageReceived += (_, e) =>
        {
            if (!e.Source.StartsWith(Origin + "/") || JsonNode.Parse(e.WebMessageAsJson) is not JsonObject m) return;
            switch (m["cmd"]?.GetValue<string>())
            {
                case "engine.answer":
                    if (waiting.TryRemove(m["id"]!.GetValue<int>(), out var task)) task.TrySetResult(m["answer"] as JsonObject);
                    break;
                case "engine.status":
                    EngineStatus = m["status"]!.GetValue<string>();
                    if (m["updated"] is JsonValue v && v.TryGetValue<double>(out var time)) EngineUpdated = (long)time;
                    if (EngineStatus == "ready") engine.TrySetResult();
                    Message?.Invoke(m);
                    break;
                default: Message?.Invoke(m); break;
            }
        };
        core.Navigate(Origin + "/index.html");
    }

    /// <summary>Liefert die Dateien der Oberfläche aus dem Programmordner aus. Es gibt keinen lokalen Webserver.</summary>
    public void ServeFiles(CoreWebView2 core, Func<CoreWebView2WebResourceRequestedEventArgs, Task>? stream = null)
    {
        core.AddWebResourceRequestedFilter(Origin + "/*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += async (_, e) =>
        {
            if (!e.Request.Uri.StartsWith(Origin + "/")) return;
            var path = Uri.UnescapeDataString(new Uri(e.Request.Uri).AbsolutePath);
            if (path is "/p" or "/load" or "/write" && stream != null)
            {
                // Wird der Tab währenddessen geschlossen, ist die Anfrage hinfällig. Das darf das Programm nicht stören.
                try { using var deferral = e.GetDeferral(); await stream(e); }
                catch (Exception x) when (x is InvalidOperationException or System.Runtime.InteropServices.COMException) { }
                return;
            }
            var file = path.StartsWith("/icon/") ? Path.Combine(icons, Path.GetFileName(path) + ".png") : Path.GetFullPath(Path.Combine(Root, path.TrimStart('/')));
            var allowed = path.StartsWith("/icon/") || file.StartsWith(Root, StringComparison.OrdinalIgnoreCase);
            if (!allowed || !File.Exists(file)) { e.Response = core.Environment.CreateWebResourceResponse(null, 404, "Not Found", ""); return; }
            var type = Path.GetExtension(file) switch { ".html" => "text/html; charset=utf-8", ".js" => "text/javascript; charset=utf-8", ".css" => "text/css; charset=utf-8", ".svg" => "image/svg+xml", ".png" => "image/png", _ => "application/octet-stream" };
            e.Response = core.Environment.CreateWebResourceResponse(new MemoryStream(File.ReadAllBytes(file)), 200, "OK", $"Content-Type: {type}\r\nCache-Control: no-store\r\nContent-Security-Policy: {Policy}");
        };
    }

    public void Send(JsonObject message)
    {
        Sent?.Invoke(message);
        try { if (!View.IsDisposed && View.CoreWebView2 is { } core) core.PostWebMessageAsJson(message.ToJsonString()); }
        catch (Exception x) when (x is InvalidOperationException or System.Runtime.InteropServices.COMException) { }
    }

    async Task<JsonObject?> Ask(JsonObject request)
    {
        // Beim Start kurz auf die Filter warten, damit schon die erste Seite geschützt ist.
        if (!EngineReady && EngineStatus == "loading") await Task.WhenAny(engine.Task, Task.Delay(4000));
        if (!EngineReady) return null;
        var id = ++next;
        request["type"] = "engine";
        request["id"] = id;
        var task = waiting[id] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Send(request);
        await Task.WhenAny(task.Task, Task.Delay(4000));
        waiting.TryRemove(id, out _);
        return task.Task.IsCompleted ? await task.Task : null;
    }

    public async Task<(bool block, string? contentType, string? body)> Match(string url, string source, string kind)
    {
        var a = await Ask(new() { ["op"] = "match", ["url"] = url, ["source"] = source, ["kind"] = kind });
        return (a?["block"]?.GetValue<bool>() == true, a?["contentType"]?.GetValue<string>(), a?["body"]?.GetValue<string>());
    }

    public async Task<(string styles, string[] scripts)> Cosmetics(string url, JsonObject? dom)
    {
        var a = await Ask(new() { ["op"] = "cosmetics", ["url"] = url, ["dom"] = dom?.DeepClone() });
        return (a?["styles"]?.GetValue<string>() ?? "", (a?["scripts"] as JsonArray)?.Select(x => x!.GetValue<string>()).ToArray() ?? []);
    }
}
