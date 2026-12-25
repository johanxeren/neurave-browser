using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace NeuraveBrowser;

/// <summary>NeuraveBrowser.exe --selbsttest bericht.json prüft das echte Programm samt WebView2 mit einem eigenen, leeren Profil.
/// Die Testseiten kommen von diesem PC; das normale Profil bleibt unberührt.</summary>
internal static class SelfTest
{
    const string Manifest = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720\nhd.m3u8\n";

    public static int Run(string report)
    {
        var folder = Directory.CreateTempSubdirectory("neurave-selbsttest-").FullName;
        using var server = new Server();
        var results = new JsonObject();
        var failed = 0;
        using (var form = new MainForm(null, folder))
        {
            form.Data.Settings.AllowLocal = true;
            form.Data.Settings.SecureDns = false;
            form.Data.Settings.StartPage = "own";
            var trace = new JsonArray();
            var pictures = Path.GetDirectoryName(Path.GetFullPath(report))!;
            var sent = new List<JsonObject>();
            form.Ui.Sent += m => sent.Add((JsonObject)m.DeepClone());
            form.Shown += async (_, _) =>
            {
                try { await Steps(form, server.Port, sent, trace, pictures, Check); }
                catch (Exception e) { results["Abbruch"] = e.ToString(); failed++; }
                form.Close();
            };
            async Task Check(string name, Func<Task<bool>> test)
            {
                var ok = false;
                string? error = null;
                try { for (var i = 0; i < 80 && !(ok = await test()); i++) await Task.Delay(100); }
                catch (Exception e) { error = e.Message; }
                results[name] = ok ? "ok" : "FEHLER" + (error == null ? "" : ": " + error);
                if (!ok) failed++;
            }
            Application.Run(form);
            if (failed > 0) results["Ablauf"] = trace;
        }
        results["Fehler"] = failed;
        File.WriteAllText(report, results.ToJsonString(new() { WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
        // WebView2 gibt sein Profil erst kurz nach dem Schließen frei.
        for (var i = 0; i < 20 && Directory.Exists(folder); i++)
            try { Directory.Delete(folder, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(500); }
        return failed;
    }

    static async Task Steps(MainForm form, int port, List<JsonObject> sent, JsonArray trace, string pictures, Func<string, Func<Task<bool>>, Task> check)
    {
        // Echte Domainnamen, weil allgemeine Ausblendregeln für reine IP-Adressen nicht gelten.
        string site = $"http://selbsttest.example:{port}/", other = $"http://rahmen.test:{port}/";
        form.Proxy.Map("selbsttest.example");
        form.Proxy.Map("rahmen.test");
        Task<bool> Is(bool value) => Task.FromResult(value);
        bool Media(string part, bool body = false) => sent.Any(m => m["type"]?.GetValue<string>() == "media" && m["report"]!["url"]!.GetValue<string>().Contains(part) && (!body || m["report"]!["body"]!.GetValue<string>().StartsWith("#EXTM3U")));

        await check("Oberfläche und Tab gestartet", () => Is(form.TabHost is { Active: not null }));
        await check("Werbefilter geladen", () => Is(form.Ui.EngineReady));
        var tabs = form.TabHost!;
        tabs.Trace += line => trace.Add(line);
        async Task Picture(string name)
        {
            await Task.Delay(700);
            form.Activate();
            var area = form.Bounds;
            using var image = new Bitmap(area.Width, area.Height);
            using (var g = Graphics.FromImage(image)) g.CopyFromScreen(area.Location, Point.Empty, area.Size);
            image.Save(Path.Combine(pictures, $"bild-{name}.png"), System.Drawing.Imaging.ImageFormat.Png);
        }
        async Task<string> Ui(string code) => await form.Ui.View.CoreWebView2.ExecuteScriptAsync(code);
        async Task<string> Js(string code) => tabs.Active?.Core is { } core ? await core.ExecuteScriptAsync(code) : "";

        await tabs.Go(tabs.Active, site);
        await check("Seite geladen", async () => await Js("document.title") == "\"Selbsttest\"");
        await check("Manifest im eingebetteten Player erkannt", () => Is(Media("/getarnt", true)));
        await check("Manifest im Netzwerk erkannt", () => Is(Media("/film.m3u8", true)));
        await check("MP4 erkannt", () => Is(Media("/film.mp4")));
        await check("Werbeskript blockiert", async () => await Js("window.werbung") == "\"blockiert\"" && tabs.Active!.Blocked > 0);
        await check("Werbefläche ausgeblendet", async () => await Js("getComputedStyle(document.querySelector('.ad-slot')).display") == "\"none\"");
        await check("Regeln laufen vor der Seite", async () => await Js("window.regeln") == "true");
        await check("Verlauf gespeichert", () => Is(form.Data.History("", 10).Any(v => v.Url == site && v.Title == "Selbsttest")));

        await Ui("document.getElementById('videos').click()");
        await Picture("videos");
        await check("Seite und Seitenleiste überlappen nicht", async () => await Ui("(()=>{const p=document.getElementById('page').getBoundingClientRect(),s=document.getElementById('panel').getBoundingClientRect();return p.right<=s.left+1&&p.width>200})()") == "true");
        form.WindowState = FormWindowState.Maximized;
        await Picture("maximiert");
        await check("Maximiert liegt nichts außerhalb des Bildschirms", () => Is(Screen.FromControl(form).WorkingArea.Contains(form.RectangleToScreen(form.ClientRectangle))));
        form.WindowState = FormWindowState.Normal;

        var count = tabs.All.Count;
        await Js($"window.open('{other}leer')");
        await check("Popup ohne Klick blockiert", () => Is(sent.Any(m => m["type"]?.GetValue<string>() == "popup") && tabs.All.Count == count));
        // Einmal wie nach einem Klick, einmal von der Seite selbst über einen Zeitgeber.
        int Redirects() => sent.Count(m => m["redirect"]?.GetValue<bool>() == true);
        await Js("location.href='http://ad.doubleclick.net/klick'");
        await check("Werbe-Weiterleitung nach Klick blockiert", () => Is(Redirects() == 1));
        await Js("setTimeout(()=>location.href='http://ad.doubleclick.net/zeit',300)");
        await check("Werbe-Weiterleitung per Skript blockiert", () => Is(Redirects() == 2));
        await Task.Delay(500);
        await check("Seite bleibt nach blockierter Weiterleitung stehen", async () => await Js("document.title") == "\"Selbsttest\"" && tabs.Active!.Url == site);
        await Js($"location.href='{other}leer'");
        await check("Normale Weiterleitung funktioniert", async () => await Js("document.title") == "\"Leer\"");
        await check("Regeln laufen auch nach einer Weiterleitung vor der Seite", async () => await Js("window.regeln") == "true");
        tabs.Active!.Core!.GoBack();
        await check("Zurück funktioniert", async () => await Js("document.title") == "\"Selbsttest\"");

        // Bewusst angeklickter Link: darf auch dann öffnen, wenn ein Filter passt. Hier ein echter, vertrauenswürdiger Mausklick.
        await Js("(()=>{const a=document.createElement('a');a.href='/leer';a.textContent='x';a.style='position:fixed;inset:0;z-index:9;background:#fff';document.body.append(a)})()");
        foreach (var type in new[] { "mousePressed", "mouseReleased" })
            await tabs.Active!.Core!.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", $$"""{"type":"{{type}}","x":60,"y":60,"button":"left","clickCount":1}""");
        await check("Linkklick öffnet die Seite", async () => await Js("document.title") == "\"Leer\"" && tabs.Active!.Intent == site + "leer");

        var download = Path.Combine(form.DataFolder, "test.mp4");
        form.Saved!.Folder = form.DataFolder;
        await Js($"(()=>{{const a=document.createElement('a');a.href='{site}film.mp4';a.download='test.mp4';a.click()}})()");
        await check("Download gespeichert", () => Is(sent.Any(m => m["type"]?.GetValue<string>() == "downloads" && m["items"]!.AsArray().Any(d => d!["state"]!.GetValue<string>() == "done")) && File.Exists(download)));

        var from = tabs.Active!;
        // Speichern wie über den Knopf in der Videoliste: einmal die Datei selbst, einmal aus einem Manifest zusammengesetzt.
        Task Save(string name, string kind, string title) => Ui($$"""send('save', { tab: '{{from.Id}}', video: { url: '{{site + name}}', type: '{{kind}}', title: '{{title}}', height: 0 } })""");
        bool Mp4(string name) => Path.Combine(form.DataFolder, name) is var path && File.Exists(path) && new FileInfo(path).Length > 6000 && Encoding.ASCII.GetString(File.ReadAllBytes(path), 4, 4) == "ftyp";
        await Save("film.mp4", "file", "Datei: Test?");
        await check("Video als Datei gespeichert", () => Is(Mp4("Datei Test.mp4")));
        await Save("ganz.m3u8", "hls", "Stream");
        await check("Video aus Manifest als MP4 gespeichert", () => Is(Mp4("Stream.mp4")));
        await Save("geheim.m3u8", "hls", "Geheim");
        await check("Verschlüsseltes Video abgelehnt", () => Is(sent.Any(m => m["type"]?.GetValue<string>() == "downloads" && m["items"]!.AsArray().Any(d => d!["error"]!.GetValue<string>() == "encrypted")) && !File.Exists(Path.Combine(form.DataFolder, "Geheim.mp4"))));
        await Ui("togglePanel('downloads')");
        await Picture("downloads");

        await tabs.Play(from, new() { ["url"] = site + "film.mp4", ["type"] = "file", ["title"] = "Test" });
        await check("Eigener Player spielt", async () => await Js("document.getElementById('video').currentTime > 0.3") == "true");
        await Picture("player");
        tabs.Close(tabs.Active!);
        await check("Tab geschlossen", () => Is(tabs.All.Count == count));

        // Neuer Tab: sofort tippen, während die Seite lädt und ihr eigenes Suchfeld ansteuert.
        await Task.WhenAll(form.NewTab(site + "fokus"), Type());
        async Task Type()
        {
            await Task.Delay(150);
            foreach (var letter in "wetter")
            {
                await form.Ui.View.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.insertText", $$"""{"text":"{{letter}}"}""");
                await Task.Delay(120);
            }
        }
        await check("Neuer Tab: Seite geladen", async () => await Js("document.title") == "\"Fokus\"");
        await Task.Delay(400);
        await check("Neuer Tab: Getipptes steht in der Adressleiste", async () => await Ui("document.activeElement===input&&editing&&input.value") == "\"wetter\"");
        tabs.Close(tabs.Active!);

        await tabs.Open(site + "leer");
        await check("Zweiter Tab lädt", async () => await Js("document.title") == "\"Leer\"");
        form.Data.Settings.AllowLocal = false;
        await check("Zugriff auf diesen PC gesperrt", async () => await Js($"(()=>{{fetch('{site}film.m3u8?'+Math.random()).then(r=>window.zugriff=r.status,()=>window.zugriff=0);return window.zugriff??null}})()") is "502" or "0");
    }

    sealed class Server : IDisposable
    {
        readonly TcpListener listener = new(IPAddress.Loopback, 0);
        readonly byte[] film;
        public int Port { get; }

        public Server()
        {
            using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("selbsttest.mp4")!;
            using var copy = new MemoryStream();
            stream.CopyTo(copy);
            film = copy.ToArray();
            listener.Start();
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            _ = Task.Run(async () =>
            {
                try { while (true) { var client = await listener.AcceptTcpClientAsync(); _ = Task.Run(() => Serve(client)); } }
                catch (Exception e) when (e is SocketException or ObjectDisposedException) { }
            });
        }

        async Task Serve(TcpClient client)
        {
            using var _ = client;
            try
            {
                var stream = client.GetStream();
                using var reader = new StreamReader(stream, Encoding.ASCII, false, 4096, true);
                var path = (await reader.ReadLineAsync())?.Split(' ').ElementAtOrDefault(1)?.Split('?')[0];
                long from = 0, to = film.Length - 1;
                var ranged = false;
                while (await reader.ReadLineAsync() is { Length: > 0 } line)
                    if (line.StartsWith("Range: bytes=", StringComparison.OrdinalIgnoreCase))
                    {
                        var parts = line[13..].Split('-');
                        ranged = long.TryParse(parts[0], out from);
                        if (long.TryParse(parts[1], out var end)) to = Math.Min(end, to);
                    }
                var (type, body) = path switch
                {
                    "/" => ("text/html", Encoding.UTF8.GetBytes($"""
                        <!doctype html><meta charset="utf-8"><script>window.regeln=!!window.__nbRules</script><title>Selbsttest</title>
                        <div class="ad-slot">Werbung</div>
                        <script src="http://ad.doubleclick.net/tag.js" onload="window.werbung='geladen'" onerror="window.werbung='blockiert'"></script>
                        <video src="/film.mp4" muted preload="auto"></video><iframe src="http://rahmen.test:{Port}/rahmen"></iframe>
                        """)),
                    "/rahmen" => ("text/html", "<!doctype html><script>fetch('/getarnt').then(r=>r.text());fetch('/film.m3u8')</script>"u8.ToArray()),
                    "/leer" => ("text/html", "<!doctype html><script>window.regeln=!!window.__nbRules</script><title>Leer</title>"u8.ToArray()),
                    "/fokus" => ("text/html", "<!doctype html><title>Fokus</title><input autofocus><script>const i=document.querySelector('input');for(const t of [0,100,300,600])setTimeout(()=>i.focus(),t)</script>"u8.ToArray()),
                    "/getarnt" => ("text/plain", Encoding.UTF8.GetBytes(Manifest)),
                    "/film.m3u8" => ("application/vnd.apple.mpegurl", Encoding.UTF8.GetBytes(Manifest)),
                    "/ganz.m3u8" => ("application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\nfilm.mp4\n#EXT-X-ENDLIST\n"u8.ToArray()),
                    "/geheim.m3u8" => ("application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI=\"schluessel\"\n#EXTINF:1,\nfilm.mp4\n#EXT-X-ENDLIST\n"u8.ToArray()),
                    "/film.mp4" => ("video/mp4", film[(int)from..(int)(to + 1)]),
                    _ => ("", Array.Empty<byte>())
                };
                var partial = ranged && path == "/film.mp4";
                var head = $"HTTP/1.1 {(type == "" ? "404 Not Found" : partial ? "206 Partial Content" : "200 OK")}\r\nContent-Type: {type}\r\nContent-Length: {body.Length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n{(partial ? $"Content-Range: bytes {from}-{to}/{film.Length}\r\n" : "")}\r\n";
                await stream.WriteAsync(Encoding.ASCII.GetBytes(head));
                await stream.WriteAsync(body);
            }
            catch (Exception e) when (e is IOException or SocketException) { }
        }

        public void Dispose() => listener.Stop();
    }
}
