using System.IO.Pipes;

namespace NeuraveBrowser;

internal static class Program
{
    public static string Extra = "";
    public static int Variante;
    const string Instance = "NeuraveBrowser.Instance.1";

    [STAThread]
    static void Main(string[] args)
    {
        if (args is ["--selbsttest", var report])
        {
            ApplicationConfiguration.Initialize();
            Environment.ExitCode = SelfTest.Run(report);
            return;
        }
        if (args is ["--diagnose", var place, ..])
        {
            Extra = args.ElementAtOrDefault(3) ?? "";
            Variante = int.Parse(args.ElementAtOrDefault(2) ?? "0");
            ApplicationConfiguration.Initialize();
            Environment.ExitCode = Diagnose.Run(place);
            return;
        }
        var url = args.FirstOrDefault(a => a.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || a.StartsWith("https://", StringComparison.OrdinalIgnoreCase));
        using var mutex = new Mutex(true, @"Local\" + Instance, out var first);
        if (!first)
        {
            // Läuft schon: Adresse an das offene Fenster geben.
            try
            {
                using var pipe = new NamedPipeClientStream(".", Instance, PipeDirection.Out, PipeOptions.CurrentUserOnly);
                pipe.Connect(3000);
                // Nur so darf sich das offene Fenster nach vorne holen, sonst blinkt es bloß in der Taskleiste.
                AllowSetForegroundWindow(-1);
                using var writer = new StreamWriter(pipe);
                writer.WriteLine(url ?? "");
            }
            catch (Exception e) when (e is IOException or TimeoutException or UnauthorizedAccessException) { }
            return;
        }
        ApplicationConfiguration.Initialize();
        using var form = new MainForm(url);
        _ = Listen(form);
        Application.Run(form);
        if (!form.RestartWanted) return;
        mutex.Dispose();
        System.Diagnostics.Process.Start(Environment.ProcessPath!)?.Dispose();
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool AllowSetForegroundWindow(int process);

    static async Task Listen(MainForm form)
    {
        while (!form.IsDisposed)
        {
            try
            {
                using var pipe = new NamedPipeServerStream(Instance, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                await pipe.WaitForConnectionAsync();
                using var reader = new StreamReader(pipe);
                var line = await reader.ReadLineAsync();
                form.OpenFromOutside(string.IsNullOrWhiteSpace(line) ? null : line);
            }
            catch (IOException) { await Task.Delay(500); }
        }
    }
}
