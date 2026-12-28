using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

namespace NeuraveBrowser;

/// <summary>Nur für die Fehlersuche: misst den Hauptthread in einzelnen Lagen.</summary>
internal static class Diagnose
{
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern nint OpenThread(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll")] static extern uint SuspendThread(nint thread);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(nint thread);
    [DllImport("kernel32.dll")] static extern unsafe int GetThreadContext(nint thread, byte* context);
    [DllImport("kernel32.dll")] static extern unsafe void RtlCaptureContext(byte* context);
    [DllImport("kernel32.dll")] static extern nint RtlLookupFunctionEntry(ulong pc, out ulong image, nint table);
    [DllImport("kernel32.dll")] static extern unsafe nint RtlVirtualUnwind(uint type, ulong image, ulong pc, nint entry, byte* context, out nint data, out ulong frame, nint pointers);
    [DllImport("user32.dll")] static extern nint SetWindowsHookExW(int kind, HookProc proc, nint module, uint thread);
    [DllImport("user32.dll")] static extern nint CallNextHookEx(nint hook, int code, nint w, nint l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern unsafe int GetClassNameW(nint window, char* text, int size);
    [DllImport("dbghelp.dll")] static extern bool SymInitializeW(nint process, nint path, bool invade);
    [DllImport("dbghelp.dll")] static extern uint SymSetOptions(uint options);
    [DllImport("dbghelp.dll")] static extern unsafe bool SymFromAddrW(nint process, ulong address, out ulong offset, byte* symbol);
    delegate nint HookProc(int code, nint w, nint l);

    const int ContextSize = 1232, Rsp = 0x98, Rip = 0xF8;
    static readonly ConcurrentDictionary<string, int> counts = new();
    static readonly ConcurrentDictionary<nint, string> classes = new();
    static HookProc? posted, sent;
    static readonly ConcurrentDictionary<string, int> places = new();
    static int early;
    [DllImport("user32.dll")] static extern nint GetAncestor(nint window, uint kind);
    static string Tree(nint window) { var text = $"{window:x}:{Class(window)}"; for (var i = 0; i < 3 && GetAncestor(window, 1) is var up && up != 0 && Class(up) != "#32769"; i++) { window = up; text += $"<{up:x}"; } return text; }
    static StreamWriter file = null!;
    static readonly Stopwatch clock = Stopwatch.StartNew();
    static (string name, ulong from, ulong to)[] modules = [];

    static void Line(string text) { lock (file) file.WriteLine($"{clock.Elapsed.TotalSeconds,6:0.0} s  {text}"); }

    static unsafe string Class(nint window) => window == 0 ? "-" : classes.GetOrAdd(window, w => { var text = stackalloc char[128]; var n = GetClassNameW(w, text, 128); return new string(text, 0, n); });
    static void Count(string kind, uint message, nint window) => counts.AddOrUpdate($"{kind} {message:x} {Class(window)}", 1, (_, n) => n + 1);

    public static unsafe int Run(string report)
    {
        file = new(report) { AutoFlush = true };
        var folder = Directory.CreateTempSubdirectory("neurave-selbsttest-").FullName;
        using var server = new Server();
        using var form = new MainForm(null, folder);
        form.Data.Settings.AllowLocal = true;
        form.Data.Settings.SecureDns = false;
        form.Data.Settings.StartPage = "own";
        form.Proxy.Map("selbsttest.example");
        var id = GetCurrentThreadId();
        posted = (code, w, l) => { if (code == 0 && w == 1) Count("geholt", *(uint*)(l + 8), *(nint*)l); return CallNextHookEx(0, code, w, l); };
        // CWPSTRUCT: lParam, wParam, message, hwnd
        sent = (code, w, l) =>
        {
            if (code == 0)
            {
                uint message = *(uint*)(l + 16); var window = *(nint*)(l + 24);
                Count("gesendet", message, window);
                if (message == 0x46)
                {
                    var pos = *(nint*)l;
                    var what = $"{Tree(window)} {*(int*)(pos + 16)},{*(int*)(pos + 20)} {*(int*)(pos + 24)}x{*(int*)(pos + 28)} flags={*(uint*)(pos + 32):x}";
                    places.AddOrUpdate(what, 1, (_, n) => n + 1);
                    if (early < 45) { early++; Line("    pos " + what); }
                }
                if (message == 0x18 && early < 45) { early++; Line($"    zeigen {Tree(window)} {*(nint*)(l + 8)}"); }
            }
            return CallNextHookEx(0, code, w, l);
        };
        SetWindowsHookExW(3, posted, 0, id);
        SetWindowsHookExW(4, sent, 0, id);
        form.Shown += (_, _) => new Thread(() => { try { Phases(form, server.Port, id); } catch (Exception e) { Line("Abbruch: " + e); } Line("Ende"); Process.GetCurrentProcess().Kill(); }) { IsBackground = true, Priority = ThreadPriority.AboveNormal }.Start();
        Application.Run(form);
        return 0;
    }

    static void Phases(MainForm form, int port, uint id)
    {
        var site = $"http://selbsttest.example:{port}/";
        Line($"Variante {Program.Variante}, WebView2 {Microsoft.Web.WebView2.Core.CoreWebView2Environment.GetAvailableBrowserVersionString()}, Zusatz '{Program.Extra}', Skalierung {form.DeviceDpi}");
        void On(Action action) => form.BeginInvoke(() => { try { action(); } catch (Exception e) { Line("Fehler: " + e.Message); } });
        void Phase(string name, Action action, int wait = 700) { Line("-- " + name); early = 0; On(action); Thread.Sleep(wait); Measure(form, id, name); }
        for (var i = 0; i < 100 && form.TabHost is not { Active: not null }; i++) Thread.Sleep(100);
        var tabs = form.TabHost!;
        tabs.Trace += text => Line("  " + text);
        Phase("Seite geladen", () => _ = tabs.Go(tabs.Active, site + "leer"));
        for (var i = 1; i <= 3; i++)
        {
            Phase("Zweiter Tab " + i, () => _ = tabs.Open(site + "leer"));
            Phase("geschlossen " + i, () => tabs.Close(tabs.Active!));
        }
        Phase("Tab im Hintergrund", () => _ = tabs.Open(site + "leer", false));
        Phase("Zum Hintergrundtab", () => tabs.Step(1));
        Phase("Zwanzig schnelle Wechsel", async () => { for (var i = 0; i < 20; i++) { tabs.Step(1); await Task.Delay(50); } }, 1700);
        Phase("Größe ändern", async () => { var size = form.Size; for (var i = 0; i < 40; i++) { form.Size = new(size.Width - 4 * i, size.Height - 3 * i); await Task.Delay(10); } form.Size = size; }, 1200);
        Phase("Player", () => _ = tabs.Play(tabs.Active!, new() { ["url"] = site + "stumm.mp4", ["type"] = "file", ["title"] = "Test" }), 1500);
        Phase("Player geschlossen", () => tabs.Close(tabs.Active!));
    }

    static void Measure(MainForm form, uint id, string name)
    {
        TimeSpan Cpu() { using var p = Process.GetCurrentProcess(); return p.Threads.Cast<ProcessThread>().FirstOrDefault(t => t.Id == (int)id)?.TotalProcessorTime ?? default; }
        counts.Clear(); places.Clear();
        var cpu = Cpu();
        var start = clock.ElapsedMilliseconds;
        long asked = start, worst = 0;
        var waiting = false;
        while (clock.ElapsedMilliseconds - start < 2000)
        {
            if (!waiting) { waiting = true; asked = clock.ElapsedMilliseconds; try { form.BeginInvoke(() => { worst = Math.Max(worst, clock.ElapsedMilliseconds - asked); waiting = false; }); } catch (InvalidOperationException) { } }
            Thread.Sleep(20);
        }
        if (waiting) worst = Math.Max(worst, clock.ElapsedMilliseconds - asked);
        var seconds = (clock.ElapsedMilliseconds - start) / 1000.0;
        var storm = counts.Where(c => c.Key.StartsWith("gesendet 46 ")).Sum(c => c.Value) / seconds;
        Line($"== {name}: {(storm > 50 ? "STURM" : "ruhig")} {storm:0}/s, Rechenzeit {(Cpu() - cpu).TotalMilliseconds / seconds:0} ms/s, langsamste Antwort {worst} ms");
        if (storm <= 50) return;
        foreach (var (what, n) in places.OrderByDescending(c => c.Value).Take(8)) Line($"     {n / seconds,8:0.0}/s  {what}");
    }

    static void Refresh()
    {
        using var p = Process.GetCurrentProcess();
        modules = [.. p.Modules.Cast<ProcessModule>().Select(m => (m.ModuleName, (ulong)m.BaseAddress, (ulong)m.BaseAddress + (ulong)m.ModuleMemorySize))];
    }

    static bool Known(ulong pc) { foreach (var m in modules) if (pc >= m.from && pc < m.to) return true; return false; }
    static string Module(ulong pc) { foreach (var m in modules) if (pc >= m.from && pc < m.to) return m.name; return "verwaltet"; }

    static bool symbols;
    static unsafe string Name(ulong pc)
    {
        foreach (var m in modules)
        {
            if (pc < m.from || pc >= m.to) continue;
            if (!symbols) { symbols = true; SymSetOptions(0x2 | 0x4); SymInitializeW(-1, 0, true); }
            var buffer = stackalloc byte[88 + 512];
            new Span<byte>(buffer, 600).Clear();
            *(uint*)buffer = 88; *(uint*)(buffer + 80) = 255;
            var found = SymFromAddrW(-1, pc, out var offset, buffer);
            return m.name + (found && offset < 0x3000 ? "!" + new string((char*)(buffer + 84)) + "+" + offset.ToString("x") : "+" + (pc - m.from).ToString("x"));
        }
        return "verwaltet";
    }

    static bool primed;
    /// <summary>Hält den Hauptthread für einen Augenblick an und liest nur die Rücksprungadressen. Aufgelöst wird erst danach.</summary>
    static unsafe ulong[]? Sample(uint id)
    {
        var raw = stackalloc byte[ContextSize + 16];
        var context = (byte*)(((nint)raw + 15) & ~15);
        var pcs = stackalloc ulong[48];
        if (!primed)
        {
            // Alle Aufrufe einmal am eigenen Thread, damit beim angehaltenen Hauptthread nichts mehr übersetzt wird.
            primed = true;
            RtlCaptureContext(context);
            Walk(context, pcs);
        }
        var thread = OpenThread(0x2 | 0x8 | 0x40, false, id);
        if (thread == 0) return null;
        new Span<byte>(context, ContextSize).Clear();
        *(uint*)(context + 0x30) = 0x10000B;
        var count = 0;
        var quiet = GC.TryStartNoGCRegion(1 << 20);
        try
        {
            if (SuspendThread(thread) == uint.MaxValue) return null;
            if (GetThreadContext(thread, context) != 0) count = Walk(context, pcs);
            ResumeThread(thread);
        }
        finally { if (quiet) try { GC.EndNoGCRegion(); } catch (InvalidOperationException) { } }
        CloseHandle(thread);
        return new Span<ulong>(pcs, count).ToArray();
    }
    [DllImport("kernel32.dll")] static extern bool CloseHandle(nint handle);

    static unsafe int Walk(byte* context, ulong* pcs)
    {
        var count = 0;
        while (count < 48)
        {
            var pc = *(ulong*)(context + Rip);
            if (pc == 0) break;
            pcs[count++] = pc;
            // Übersetzter Code gehört zu keinem Modul. Ihn aufzulösen, könnte auf den angehaltenen Thread warten.
            if (!Known(pc)) break;
            var entry = RtlLookupFunctionEntry(pc, out var image, 0);
            if (entry == 0) { var stack = *(ulong**)(context + Rsp); *(ulong*)(context + Rip) = *stack; *(ulong*)(context + Rsp) += 8; }
            else RtlVirtualUnwind(0, image, pc, entry, context, out _, out _, 0);
        }
        return count;
    }

    sealed class Server : IDisposable
    {
        readonly TcpListener listener = new(IPAddress.Loopback, 0);
        public int Port { get; }
        static byte[] Film(string name) { using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream(name)!; using var copy = new MemoryStream(); s.CopyTo(copy); return copy.ToArray(); }
        readonly byte[] loud = Film("selbsttest.mp4"), silent = Film("stumm.mp4");

        public Server()
        {
            listener.Start();
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            _ = Task.Run(async () => { try { while (true) { var client = await listener.AcceptTcpClientAsync(); _ = Task.Run(() => Serve(client)); } } catch (Exception e) when (e is SocketException or ObjectDisposedException) { } });
        }

        async Task Serve(TcpClient client)
        {
            using var _ = client;
            try
            {
                var stream = client.GetStream();
                using var reader = new StreamReader(stream, Encoding.ASCII, false, 4096, true);
                var path = (await reader.ReadLineAsync())?.Split(' ').ElementAtOrDefault(1)?.Split('?')[0];
                var film = path == "/stumm.mp4" ? silent : loud;
                long from = 0, to = film.Length - 1;
                var ranged = false;
                while (await reader.ReadLineAsync() is { Length: > 0 } line)
                    if (line.StartsWith("Range: bytes=", StringComparison.OrdinalIgnoreCase)) { var parts = line[13..].Split('-'); ranged = long.TryParse(parts[0], out from); if (long.TryParse(parts[1], out var end)) to = Math.Min(end, to); }
                var video = path?.EndsWith(".mp4") == true;
                var body = video ? film[(int)from..(int)(to + 1)] : "<!doctype html><title>Leer</title>"u8.ToArray();
                counts.AddOrUpdate("Anfrage " + path, 1, (_, n) => n + 1);
                await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {(video && ranged ? "206 Partial Content" : "200 OK")}\r\nContent-Type: {(video ? "video/mp4" : "text/html")}\r\nContent-Length: {body.Length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n{(video && ranged ? $"Content-Range: bytes {from}-{to}/{film.Length}\r\n" : "")}\r\n"));
                await stream.WriteAsync(body);
            }
            catch (Exception e) when (e is IOException or SocketException) { }
        }
        public void Dispose() => listener.Stop();
    }
}
