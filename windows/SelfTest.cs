using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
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
        using var log = new Log(Path.ChangeExtension(Path.GetFullPath(report), ".ablauf.txt"));
        // Nach jedem Schritt, damit auch nach einem Hänger feststeht, wie weit der Test kam.
        void Write() => File.WriteAllText(report, results.ToJsonString(new() { WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
        async Task Check(string name, Func<Task<bool>> test)
        {
            var ok = false;
            string? error = null;
            log.Step = name;
            try { for (var i = 0; i < 80 && !(ok = await test()); i++) await Task.Delay(100); }
            catch (Exception e) { error = e.Message; }
            results[name] = ok ? "ok" : "FEHLER" + (error == null ? "" : ": " + error);
            if (!ok) failed++;
            log.Line(name + ": " + results[name]);
            Write();
        }
        MainForm Start()
        {
            var form = new MainForm(null, folder);
            log.Watch(form);
            form.Data.Settings.AllowLocal = true;
            form.Data.Settings.Dns = "system"; form.Proxy.Apply();
            form.Data.Settings.StartPage = "own";
            form.Proxy.Map("selbsttest.example");
            form.Proxy.Map("rahmen.test");
            return form;
        }
        var late = Path.Combine(folder, "Neustart.mp4");
        using (var form = Start())
        {
            var trace = new JsonArray();
            var pictures = Path.GetDirectoryName(Path.GetFullPath(report))!;
            var sent = new List<JsonObject>();
            form.Ui.Sent += m => sent.Add((JsonObject)m.DeepClone());
            form.Shown += async (_, _) =>
            {
                try
                {
                    await Steps(form, server.Port, sent, line => { trace.Add(line); log.Line(line); }, pictures, Check);
                    form.Data.Settings.AllowLocal = true;
                    form.Saved!.SaveVideo($"http://selbsttest.example:{server.Port}/langsam.mp4", "file", "Neustart", 0, "", "", new("", "", ""), false);
                    await Check("Download läuft beim Schließen", () => Task.FromResult(File.Exists(late + ".teil") && new FileInfo(late + ".teil").Length > 0 && !File.Exists(late)));
                }
                catch (Exception e) { results["Abbruch"] = e.ToString(); failed++; }
                // Close() würde wegen des laufenden Downloads nachfragen.
                Application.Exit();
            };
            Application.Run(form);
            if (failed > 0) results["Ablauf"] = trace;
        }
        // Der alte WebView2-Prozess muss beendet sein, bevor dasselbe Profil wieder öffnet.
        Thread.Sleep(4000);
        using (var form = Start())
        {
            form.Shown += async (_, _) =>
            {
                await Check("Download geht nach dem Neustart weiter", () => Task.FromResult(File.Exists(late) && File.ReadAllBytes(late).AsSpan().SequenceEqual(File.ReadAllBytes(Path.Combine(folder, "Datei Test.mp4")))));
                Application.Exit();
            };
            Application.Run(form);
        }
        results["Fehler"] = failed;
        Write();
        // WebView2 gibt sein Profil erst kurz nach dem Schließen frei.
        for (var i = 0; i < 20 && Directory.Exists(folder); i++)
            try { Directory.Delete(folder, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(500); }
        return failed;
    }

    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, int x, int y, uint data, nint extra);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateDC(string? driver, string device, string? port, IntPtr mode);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr device);
    [DllImport("gdi32.dll")] static extern int GetDeviceCaps(IntPtr device, int index);
    /// <summary>Bildrate des Monitors, auf dem das Fenster liegt. Mehrere Monitore laufen oft verschieden schnell.</summary>
    static int RefreshRate(Control control)
    {
        var device = CreateDC(null, Screen.FromControl(control).DeviceName, null, IntPtr.Zero);
        try { return Math.Max(30, GetDeviceCaps(device, 116)); } finally { DeleteDC(device); }
    }

    /// <summary>Schreibt mit, was wann geschah und wie flüssig das Programm dabei blieb. Bleibt die Oberfläche stehen, beendet der Wächter den Test.</summary>
    sealed class Log : IDisposable, IMessageFilter
    {
        const int Patience = 60_000;
        readonly StreamWriter file;
        readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
        readonly System.Threading.Timer timer;
        readonly ConcurrentDictionary<string, int> counts = new();
        readonly int main = CurrentThread;
        Control? control;
        long asked, slowest;
        bool waiting;
        TimeSpan busy;
        public string Step = "Start";

        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        public static int CurrentThread => (int)GetCurrentThreadId();
        /// <summary>Bisherige Rechenzeit eines Threads.</summary>
        public static TimeSpan Time(int thread)
        {
            using var process = System.Diagnostics.Process.GetCurrentProcess();
            return process.Threads.Cast<System.Diagnostics.ProcessThread>().FirstOrDefault(t => t.Id == thread)?.TotalProcessorTime ?? default;
        }

        public Log(string path)
        {
            file = new(path) { AutoFlush = true };
            timer = new(_ => Tick(), null, 1000, 1000);
            Application.AddMessageFilter(this);
        }

        /// <summary>Zählt, welche Windows-Nachrichten den Hauptthread beschäftigen.</summary>
        public bool PreFilterMessage(ref Message m) { counts.AddOrUpdate($"Nachricht {m.Msg:x}", 1, (_, n) => n + 1); return false; }

        public void Line(string text) { lock (file) file.WriteLine($"{clock.Elapsed.TotalSeconds,7:0.0} s  {text}"); }

        public void Watch(MainForm form)
        {
            void Count(string what) => counts.AddOrUpdate(what, 1, (_, n) => n + 1);
            form.Ui.Sent += m => Count("an " + m["type"]);
            form.Ui.Message += m => Count("von " + m["cmd"]);
            form.Activated += (_, _) => Count("Fenster vorn");
            form.Deactivate += (_, _) => Count("Fenster hinten");
            form.Ui.View.GotFocus += (_, _) => Count("Fokus Oberfläche");
            form.Shown += (_, _) => control = form;
            form.FormClosed += (_, _) => control = null;
        }

        void Tick()
        {
            if (!Monitor.TryEnter(timer)) return;
            try
            {
                var now = Time(main);
                var delay = waiting ? clock.ElapsedMilliseconds - asked : slowest;
                var seen = string.Join(", ", counts.OrderByDescending(c => c.Value).Take(10).Select(c => $"{c.Key} {c.Value}"));
                counts.Clear();
                Line($"    Antwort nach {delay} ms, Rechenzeit {(now - busy).TotalMilliseconds:0} ms, {seen}");
                busy = now;
                if (waiting && delay > Patience)
                {
                    Line("Abbruch: Die Oberfläche steht seit " + delay / 1000 + " Sekunden, Schritt: " + Step);
                    Environment.Exit(99);
                }
                if (waiting || control is not { IsHandleCreated: true } target) return;
                (waiting, asked) = (true, clock.ElapsedMilliseconds);
                try { target.BeginInvoke(() => (slowest, waiting) = (clock.ElapsedMilliseconds - asked, false)); }
                catch (InvalidOperationException) { waiting = false; }
            }
            finally { Monitor.Exit(timer); }
        }

        public void Dispose() { Application.RemoveMessageFilter(this); timer.Dispose(); lock (file) file.Dispose(); }
    }

    static async Task Steps(MainForm form, int port, List<JsonObject> sent, Action<string> trace, string pictures, Func<string, Func<Task<bool>>, Task> check)
    {
        // Echte Domainnamen, weil allgemeine Ausblendregeln für reine IP-Adressen nicht gelten.
        string site = $"http://selbsttest.example:{port}/", other = $"http://rahmen.test:{port}/";
        Task<bool> Is(bool value) => Task.FromResult(value);
        bool Media(string part, bool body = false) => sent.Any(m => m["type"]?.GetValue<string>() == "media" && m["report"]!["url"]!.GetValue<string>().Contains(part) && (!body || m["report"]!["body"]!.GetValue<string>().StartsWith("#EXTM3U")));

        await check("Oberfläche und Tab gestartet", () => Is(form.TabHost is { Active: not null }));
        await check("Werbefilter geladen", () => Is(form.Ui.EngineReady));
        var tabs = form.TabHost!;
        tabs.Trace += trace;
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

        await check("DNS-Adressen geprüft", () => Is(DnsProxy.Address("dns.example") == "https://dns.example/dns-query" && DnsProxy.Address(" https://dns.example/abc{?dns} ") == "https://dns.example/abc"
            && DnsProxy.Address("9.9.9.9") == "https://9.9.9.9/dns-query" && DnsProxy.Address("http://dns.example/") == null && DnsProxy.Address("kein dns") == null && DnsProxy.Address("quatsch") == null));
        // Braucht Internet, daher nur auf dem Testrechner.
        if (Environment.GetEnvironmentVariable("CI") == "true")
        {
            foreach (var (name, provider) in DnsProxy.Providers) await check($"DNS-Anbieter {name} antwortet", async () => await DnsProxy.Works(provider));
            await check("Falscher DNS-Anbieter wird erkannt", async () => !await DnsProxy.Works(new("https://example.com/dns-query")));
            foreach (var choice in new[] { "quad9", "custom" })
            {
                (form.Data.Settings.Dns, form.Data.Settings.DnsOwn) = (choice, "https://dns.google/dns-query");
                form.Proxy.Apply();
                await tabs.Go(tabs.Active, "https://example.com/");
                await check($"Seite über DNS „{choice}“ geladen", async () => await Js("document.title") == "\"Example Domain\"" && form.Proxy.Mode == "secure");
                await tabs.Go(tabs.Active, site);
                await check($"Zurück von „{choice}“", async () => await Js("document.title") == "\"Selbsttest\"");
            }
            await Ui("send('setting',{name:'dnsOwn',value:'dns.quad9.net'})");
            await check("Eigener Anbieter wird geprüft und übernommen", () => Is(form.Data.Settings is { Dns: "custom", DnsOwn: "https://dns.quad9.net/dns-query" } && sent.Any(m => m["type"]?.GetValue<string>() == "dns.check" && m["error"]!.GetValue<string>() == "")));
            form.Data.Settings.Dns = "system"; form.Proxy.Apply();
        }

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

        // Eine neue Seite muss das Fenster in Ruhe lassen. Früher wurde sie danach hunderte Male je Sekunde ein- und ausgeblendet.
        var busy = 0.0;
        for (var i = 0; i < 3; i++)
        {
            await tabs.Open(other + "leer");
            await Task.Delay(700);
            var before = Log.Time(Log.CurrentThread);
            await Task.Delay(1000);
            busy = Math.Max(busy, (Log.Time(Log.CurrentThread) - before).TotalMilliseconds);
            tabs.Close(tabs.Active!);
        }
        await check($"Fenster bleibt beim Öffnen von Tabs ruhig: {busy:0} ms Rechenzeit je Sekunde", () => Is(busy < 150));

        // Mit echter Maus, daher nur auf einem Testrechner. Auf einem PC nähme der Test jemandem den Zeiger weg.
        if (Environment.GetEnvironmentVariable("CI") == "true")
        {
            var place = form.Location;
            Point Grip() => form.PointToScreen(new(form.ClientSize.Width * 2 / 3, form.LogicalToDeviceUnits(20)));
            async Task Mouse(params (int x, int y, uint button)[] steps)
            {
                form.Activate();
                var grip = Grip();
                // Eigener Thread: Solange Windows das Fenster zieht, gehört der Hauptthread der Maus.
                await Task.Run(() => { foreach (var (x, y, button) in steps) { SetCursorPos(grip.X + x, grip.Y + y); if (button != 0) mouse_event(button, 0, 0, 0, 0); Thread.Sleep(20); } });
                await Task.Delay(400);
            }
            const uint down = 2, up = 4;
            await Mouse([(0, 0, down), .. Enumerable.Range(1, 40).Select(n => (n * 4, n * 2, 0u)), (160, 80, up)]);
            await check($"Ziehen an der Tableiste verschiebt das Fenster ({form.Left - place.X}, {form.Top - place.Y})", () => Is(form.Left - place.X is > 100 and < 170 && form.Top - place.Y is > 50 and < 90));
            await Mouse((0, 0, down), (0, 0, up), (0, 0, down), (0, 0, up));
            await check("Doppelklick auf die Tableiste maximiert", () => Is(form.WindowState == FormWindowState.Maximized));
            await Mouse([(0, 0, down), .. Enumerable.Range(1, 40).Select(n => (0, n * 4, 0u)), (0, 160, up)]);
            await check("Herunterziehen löst das maximierte Fenster", () => Is(form.WindowState == FormWindowState.Normal));
            form.Location = place;
        }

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
        Task Save(string name, string kind, string title, string format = "") => Ui($$"""send('save', { tab: '{{from.Id}}', video: { url: '{{site + name}}', type: '{{kind}}', title: '{{title}}', height: 0, format: '{{format}}', audio: '' } })""");
        JsonNode? Entry(string name) => sent.LastOrDefault(m => m["type"]?.GetValue<string>() == "downloads")?["items"]!.AsArray().FirstOrDefault(d => d!["name"]!.GetValue<string>() == name);
        string Status(string name) => Entry(name)?["state"]!.GetValue<string>() ?? "";
        bool Starts(string name, params byte[] head) => Path.Combine(form.DataFolder, name) is var path && Status(name) == "done" && File.ReadAllBytes(path).AsSpan().StartsWith(head);
        bool Mp4(string name) => Path.Combine(form.DataFolder, name) is var path && File.Exists(path) && new FileInfo(path).Length > 6000 && Encoding.ASCII.GetString(File.ReadAllBytes(path), 4, 4) == "ftyp";
        await Save("film.mp4", "file", "Datei: Test?");
        await check("Video als Datei gespeichert", () => Is(Mp4("Datei Test.mp4")));
        await Save("ganz.m3u8", "hls", "Stream");
        await check("Video aus Manifest als MP4 gespeichert", () => Is(Mp4("Stream.mp4")));
        await Save("geheim.m3u8", "hls", "Geheim");
        await check("Verschlüsseltes Video abgelehnt", () => Is(sent.Any(m => m["type"]?.GetValue<string>() == "downloads" && m["items"]!.AsArray().Any(d => d!["error"]!.GetValue<string>() == "encrypted")) && !File.Exists(Path.Combine(form.DataFolder, "Geheim.mp4"))));
        await Save("ganz.m3u8", "hls", "Matroska", "mkv");
        await check("Video als MKV gespeichert", () => Is(Starts("Matroska.mkv", 0x1a, 0x45, 0xdf, 0xa3)));
        await Save("film.mp4", "file", "Ton", "m4a");
        await check("Nur Ton als M4A gespeichert", () => Is(Mp4("Ton.m4a") && Status("Ton.m4a") == "done"));
        await Save("ganz.m3u8", "hls", "Lied", "mp3");
        await check("Nur Ton als MP3 gespeichert", () => Is(Starts("Lied.mp3", "ID3"u8.ToArray()) || Starts("Lied.mp3", 0xff)));
        await Save("ganz.m3u8", "hls", "Klang", "wav");
        await check("Nur Ton als WAV gespeichert", () => Is(Starts("Klang.wav", "RIFF"u8.ToArray())));
        await Save("wacklig.mp4", "file", "Wacklig");
        await check("Nach Verbindungsabbrüchen vollständig geladen", () => Is(Status("Wacklig.mp4") == "done" && File.ReadAllBytes(Path.Combine(form.DataFolder, "Wacklig.mp4")).AsSpan().SequenceEqual(File.ReadAllBytes(Path.Combine(form.DataFolder, "Datei Test.mp4")))));
        async Task Act(string name, string action) { if (Entry(name)?["id"]?.GetValue<string>() is { } id) await Ui($"send('download', {{ id: '{id}', action: '{action}' }})"); }
        await Save("langsam.mp4", "file", "Pause");
        await check("Langsamer Download läuft", () => Is(Status("Pause.mp4") == "running" && Entry("Pause.mp4")!["received"]!.GetValue<long>() > 0));
        await Act("Pause.mp4", "pause");
        await check("Download angehalten, Teildatei bleibt", () => Is(Status("Pause.mp4") == "paused" && File.Exists(Path.Combine(form.DataFolder, "Pause.mp4.teil"))));
        await check("Angehaltener Download ist für den Neustart gemerkt", () => Is(form.Data.Downloads.Any(d => d.Path.EndsWith("Pause.mp4") && d.State == "Paused")));
        await Act("Pause.mp4", "resume");
        await check("Download fortgesetzt und fertig", () => Is(Mp4("Pause.mp4") && Status("Pause.mp4") == "done"));
        await check("Keine Reste nach fertigen Downloads", () => Is(Directory.GetFileSystemEntries(form.DataFolder, "*.teil*").Length == 0));
        await Ui("togglePanel('downloads')");
        await Picture("downloads");

        // Bildrate, während sich die Oberfläche bewegt. Es soll jedes Bild des Monitors genutzt werden.
        var hertz = RefreshRate(form);
        await Ui("window.bilder=0;(()=>{const start=performance.now();let n=0;const tick=now=>{n++;if(now-start<1500)requestAnimationFrame(tick);else window.bilder=Math.round(n*1000/(now-start))};requestAnimationFrame(tick)})()");
        foreach (var name in new[] { "settings", "history", "bookmarks", "downloads" }) { await Ui($"togglePanel('{name}')"); await Task.Delay(330); }
        for (var i = 0; i < 20 && await Ui("window.bilder") is "0"; i++) await Task.Delay(100);
        var bilder = await Ui("window.bilder");
        await check($"Bildrate der Oberfläche: {bilder} von {hertz} Bildern je Sekunde", () => Is(int.TryParse(bilder, out var n) && n >= hertz * 9 / 10));

        await tabs.Play(from, new() { ["url"] = site + "film.mp4", ["type"] = "file", ["title"] = "Test" });
        await check("Eigener Player spielt", async () => await Js("document.getElementById('video').currentTime > 0.3") == "true");
        await Picture("player");
        tabs.Close(tabs.Active!);
        await check("Tab geschlossen", () => Is(tabs.All.Count == count));

        // Neuer Tab: Die Adressleiste nimmt Eingaben an, ist aber leer und nicht markiert.
        await form.NewTab(site + "leer");
        await check("Neuer Tab: Adressleiste leer und nicht markiert", async () => await Ui("document.activeElement===input&&input.value===''&&getComputedStyle($('address')).boxShadow.includes('0px 0px 0px 1.5px')===false") == "true");
        await Picture("neuer-tab");
        tabs.Close(tabs.Active!);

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

        // In einem schmalen Fenster füllt die Seitenleiste alles. Danach muss die Seite wieder ihre volle Breite haben.
        var size = form.Size;
        form.Size = new(form.LogicalToDeviceUnits(560), size.Height);
        await Task.Delay(500);
        await Ui("togglePanel('settings')");
        await Task.Delay(700);
        await Picture("schmal");
        await Ui("togglePanel('settings')");
        await check("Schmales Fenster: Seite füllt nach dem Schließen der Leiste die Breite", async () => await Js("innerWidth>0&&Math.abs(innerWidth*devicePixelRatio-" + form.ClientSize.Width + ")<4") == "true");
        form.Size = size;
        await Task.Delay(500);

        // Zoom gilt je Seite und übersteht ein Neuladen.
        tabs.ZoomBy(tabs.Active!, 1);
        tabs.Active!.Core!.Reload();
        await Task.Delay(1000);
        await check("Zoom bleibt nach dem Neuladen", () => Is(tabs.Active!.View!.ZoomFactor is > 1.09 and < 1.11 && form.Data.Settings.Zoom.ContainsKey("selbsttest.example")));
        await tabs.Go(tabs.Active, other + "leer");
        await check("Andere Seite bleibt bei 100 %", () => Is(tabs.Active!.Url == other + "leer" && tabs.Active.View!.ZoomFactor is > .99 and < 1.01));
        await tabs.Go(tabs.Active, site + "leer");
        await check("Zoom kommt auf der Seite zurück", () => Is(tabs.Active!.View!.ZoomFactor is > 1.09 and < 1.11));
        tabs.ZoomBy(tabs.Active!, 0);
        await check("Zoom zurückgesetzt", () => Is(tabs.Active!.View!.ZoomFactor is > .99 and < 1.01 && form.Data.Settings.Zoom.Count == 0));

        var pinned = tabs.Active!;
        tabs.Pin(pinned);
        await check("Angehefteter Tab steht vorn und wird gemerkt", () => Is(tabs.All[0] == pinned && form.Data.Session.Tabs is [{ Pinned: true }, ..]));

        // Private Tabs: eigene Cookies, kein Verlauf, keine Sitzung, nach dem Schließen ist alles weg.
        await Js("document.cookie='normal=1;max-age=600'");
        await Ui("document.getElementById('newprivate').click()");
        await check("Privater Tab geöffnet", async () => tabs.Active is { Private: true } && await Ui("document.body.classList.contains('private')") == "true");
        await Picture("privat");
        await tabs.Go(tabs.Active, site + "privat");
        await check("Privater Tab lädt ohne normale Cookies", async () => await Js("document.title + document.cookie") == "\"Privat\"");
        await Js("document.cookie='geheim=1;max-age=600'");
        await check("Privates Cookie gesetzt", async () => await Js("document.cookie") == "\"geheim=1\"");
        await Task.Delay(500);
        await check("Privater Tab hinterlässt keinen Verlauf", () => Is(!form.Data.History("", 100).Any(v => v.Url.EndsWith("/privat")) && !form.Data.Session.Tabs.Any(t => t.Url.EndsWith("/privat"))));
        tabs.Close(tabs.Active!);
        await Task.Delay(1500);
        await tabs.Open(site + "privat", hidden: true);
        await check("Private Cookies sind nach dem Schließen weg", async () => await Js("document.title + document.cookie") == "\"Privat\"");
        tabs.Close(tabs.Active!);
        await tabs.Activate(pinned);
        await check("Normaler Tab behält seine Cookies", async () => (await Js("document.cookie")).Contains("normal=1"));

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
                    "/privat" => ("text/html", "<!doctype html><title>Privat</title>"u8.ToArray()),
                    "/getarnt" => ("text/plain", Encoding.UTF8.GetBytes(Manifest)),
                    "/film.m3u8" => ("application/vnd.apple.mpegurl", Encoding.UTF8.GetBytes(Manifest)),
                    "/ganz.m3u8" => ("application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\nfilm.mp4\n#EXT-X-ENDLIST\n"u8.ToArray()),
                    "/geheim.m3u8" => ("application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI=\"schluessel\"\n#EXTINF:1,\nfilm.mp4\n#EXT-X-ENDLIST\n"u8.ToArray()),
                    "/film.mp4" or "/wacklig.mp4" or "/langsam.mp4" => ("video/mp4", film[(int)from..(int)(to + 1)]),
                    _ => ("", Array.Empty<byte>())
                };
                var partial = ranged && type == "video/mp4";
                var head = $"HTTP/1.1 {(type == "" ? "404 Not Found" : partial ? "206 Partial Content" : "200 OK")}\r\nContent-Type: {type}\r\nContent-Length: {body.Length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n{(partial ? $"Content-Range: bytes {from}-{to}/{film.Length}\r\n" : "")}\r\n";
                await stream.WriteAsync(Encoding.ASCII.GetBytes(head));
                // „wacklig“ reißt nach jedem Drittel ab, „langsam“ lässt Zeit zum Anhalten.
                if (path == "/wacklig.mp4") body = body[..Math.Min(body.Length, film.Length / 3 + 1)];
                if (path == "/langsam.mp4")
                    foreach (var piece in body.Chunk(film.Length / 20)) { await stream.WriteAsync(piece); await Task.Delay(100); }
                else await stream.WriteAsync(body);
            }
            catch (Exception e) when (e is IOException or SocketException) { }
        }

        public void Dispose() => listener.Stop();
    }
}
