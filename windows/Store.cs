using System.Text.Json;
using System.Text.Json.Serialization;

namespace NeuraveBrowser;

internal sealed class Settings
{
    public bool Adblock { get; set; } = true;
    /// <summary>system, ein Name aus DnsProxy.Providers oder custom (DnsOwn).</summary>
    public string Dns { get; set; } = "cloudflare";
    public string DnsOwn { get; set; } = "";
    /// <summary>Nur noch zum Lesen: der Schalter bis Version 1.2.1.</summary>
    public bool? SecureDns { get; set; }
    public bool AllowLocal { get; set; }
    public bool RestoreSession { get; set; } = true;
    public bool SaveHistory { get; set; } = true;
    public bool SavePasswords { get; set; }
    public bool CheckUpdates { get; set; } = true;
    public string Search { get; set; } = "google";
    /// <summary>google oder own (eigene Startseite mit Lesezeichen).</summary>
    public string StartPage { get; set; } = "google";
    [JsonIgnore] public string? HomeUrl => StartPage == "google" ? "https://www.google.com/" : null;
    public string Theme { get; set; } = "system";
    public HashSet<string> AdsAllowed { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    public HashSet<string> PopupsAllowed { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>Zoom je Host, nur Abweichungen von 100 %.</summary>
    public Dictionary<string, double> Zoom { get; set; } = new(StringComparer.OrdinalIgnoreCase);
}
internal sealed record Bookmark(string Url, string Title, DateTimeOffset Added);
internal sealed class Visit
{
    public required string Url { get; init; }
    public string Title { get; set; } = "";
    public DateTimeOffset Last { get; set; }
    public int Count { get; set; }
}
internal sealed record SavedTab(string Url, string Title, bool Pinned = false);
/// <summary>Ein Download, wie er den Neustart übersteht. Downloads aus privaten Tabs kommen hier nie an.</summary>
internal sealed record SavedDownload(string Id, string Path, string Url, string Kind, string State)
{
    public string Format { get; init; } = "";
    public string Audio { get; init; } = "";
    public string Title { get; init; } = "";
    public string Error { get; init; } = "";
    public string Referer { get; init; } = "";
    public string Origin { get; init; } = "";
    public string UserAgent { get; init; } = "";
    public string Tag { get; init; } = "";
    public int Height { get; init; }
    public long Received { get; init; }
    public long Total { get; init; }
    public bool Fetched { get; init; }
}
internal sealed class Session
{
    public List<SavedTab> Tabs { get; set; } = [];
    public int Active { get; set; }
    public int[]? Window { get; set; }
    public bool Maximized { get; set; }
}

/// <summary>Alle lokalen Daten als JSON unter %LocalAppData%\NeuraveBrowser. Nichts davon verlässt den PC.</summary>
internal sealed class Store : IDisposable
{
    const int MaxVisits = 20000;
    static readonly JsonSerializerOptions Json = new() { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
    readonly string folder;
    readonly Dictionary<string, Visit> visits;
    readonly HashSet<string> dirty = [];
    readonly System.Windows.Forms.Timer timer = new() { Interval = 1500 };

    public Settings Settings { get; }
    public List<Bookmark> Bookmarks { get; }
    public Session Session { get; private set; }
    public List<SavedDownload> Downloads { get; private set; }

    public Store(string folder)
    {
        this.folder = folder;
        Directory.CreateDirectory(folder);
        Settings = Load<Settings>("settings") ?? new();
        if (Settings.SecureDns == false) Settings.Dns = "system";
        Settings.SecureDns = null;
        Settings.AdsAllowed = new(Settings.AdsAllowed, StringComparer.OrdinalIgnoreCase);
        Settings.PopupsAllowed = new(Settings.PopupsAllowed, StringComparer.OrdinalIgnoreCase);
        Settings.Zoom = new(Settings.Zoom, StringComparer.OrdinalIgnoreCase);
        Bookmarks = Load<List<Bookmark>>("bookmarks") ?? [];
        Session = Load<Session>("session") ?? new();
        Downloads = Load<List<SavedDownload>>("downloads") ?? [];
        visits = [];
        foreach (var v in Load<List<Visit>>("history") ?? []) visits[v.Url] = v;
        timer.Tick += (_, _) => Flush();
    }

    T? Load<T>(string name) where T : class
    {
        var path = Path.Combine(folder, name + ".json");
        try
        {
            // Virenscanner und Sicherungen sperren Dateien kurz. Ohne neuen Versuch würden leere Lesezeichen die echten überschreiben.
            for (var attempt = 0; ; attempt++)
                try { return File.Exists(path) ? JsonSerializer.Deserialize<T>(File.ReadAllText(path), Json) : null; }
                catch (IOException) when (attempt < 10) { Thread.Sleep(100); }
        }
        catch (JsonException)
        {
            // Beschädigte Datei aufheben statt überschreiben.
            File.Move(path, path + ".defekt", true);
            return null;
        }
        catch (IOException) { return null; }
    }

    void Save(string name, object value)
    {
        var path = Path.Combine(folder, name + ".json");
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(value, value.GetType(), Json));
        File.Move(path + ".tmp", path, true);
    }

    void Mark(string name) { dirty.Add(name); timer.Start(); }

    public void Flush()
    {
        timer.Stop();
        foreach (var name in dirty.ToArray())
            try
            {
                Save(name, name switch { "settings" => Settings, "bookmarks" => Bookmarks, "session" => Session, "downloads" => Downloads, _ => visits.Values.ToList() });
                dirty.Remove(name);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { timer.Start(); }
    }

    public void SettingsChanged() => Mark("settings");
    public void SetDownloads(List<SavedDownload> list) { if (list.SequenceEqual(Downloads)) return; Downloads = list; Mark("downloads"); }
    public void SetSession(Session session) { Session = session; Mark("session"); }

    public bool IsBookmarked(string url) => Bookmarks.Any(b => b.Url == url);
    public void ToggleBookmark(string url, string title)
    {
        if (Bookmarks.RemoveAll(b => b.Url == url) == 0) Bookmarks.Add(new(url, title.Length > 0 ? title : url, DateTimeOffset.Now));
        Mark("bookmarks");
    }

    /// <summary>Fügt fremde Lesezeichen hinzu und lässt schon vorhandene aus. Gibt die Zahl der neuen zurück.</summary>
    public int Import(IEnumerable<(string url, string title)> found)
    {
        var known = Bookmarks.Select(b => b.Url).ToHashSet();
        var before = Bookmarks.Count;
        foreach (var (url, title) in found) if (known.Add(url)) Bookmarks.Add(new(url, title.Length > 0 ? title : url, DateTimeOffset.Now));
        if (Bookmarks.Count > before) Mark("bookmarks");
        return Bookmarks.Count - before;
    }

    public void Visited(string url, string title)
    {
        if (!Settings.SaveHistory) return;
        if (!visits.TryGetValue(url, out var v)) visits[url] = v = new Visit { Url = url };
        if (title.Length > 0) v.Title = title;
        v.Last = DateTimeOffset.Now;
        v.Count++;
        if (visits.Count > MaxVisits) foreach (var old in visits.Values.OrderBy(x => x.Last).Take(MaxVisits / 10).ToList()) visits.Remove(old.Url);
        Mark("history");
    }
    public void Retitle(string url, string title)
    {
        if (title.Length > 0 && visits.TryGetValue(url, out var v) && v.Title != title) { v.Title = title; Mark("history"); }
    }
    public void Forget(string? url)
    {
        if (url == null) visits.Clear(); else visits.Remove(url);
        Mark("history");
    }

    static bool Hit(string[] words, string url, string title) =>
        words.All(w => url.Contains(w, StringComparison.OrdinalIgnoreCase) || title.Contains(w, StringComparison.OrdinalIgnoreCase));

    public IEnumerable<Visit> History(string query, int max)
    {
        var words = query.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        return visits.Values.Where(v => Hit(words, v.Url, v.Title)).OrderByDescending(v => v.Last).Take(max);
    }

    public IEnumerable<Visit> Frequent(int max) =>
        visits.Values.Where(v => v.Count > 1).GroupBy(v => Sites.Host(v.Url))
            .Select(g => g.OrderByDescending(v => v.Count).ThenBy(v => v.Url.Length).First())
            .OrderByDescending(v => v.Count).Take(max);

    public IEnumerable<(string url, string title, bool bookmark)> Suggest(string query, int max)
    {
        var words = query.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (words.Length == 0) return [];
        double Score(string url, int count, DateTimeOffset last, bool mark)
        {
            var host = Sites.Host(url);
            if (host.StartsWith("www.", StringComparison.OrdinalIgnoreCase)) host = host[4..];
            return (host.StartsWith(words[0], StringComparison.OrdinalIgnoreCase) ? 50 : 0) + (mark ? 15 : 0)
                + Math.Min(count, 30) + Math.Max(0, 20 - (DateTimeOffset.Now - last).TotalDays) - Math.Min(url.Length, 200) / 20.0;
        }
        var marks = Bookmarks.Where(b => Hit(words, b.Url, b.Title)).Select(b => (b.Url, b.Title, true, Score(b.Url, visits.GetValueOrDefault(b.Url)?.Count ?? 0, b.Added, true)));
        var seen = visits.Values.Where(v => !IsBookmarked(v.Url) && Hit(words, v.Url, v.Title)).Select(v => (v.Url, v.Title, false, Score(v.Url, v.Count, v.Last, false)));
        return marks.Concat(seen).OrderByDescending(x => x.Item4).Take(max).Select(x => (x.Item1, x.Item2, x.Item3));
    }

    public void Dispose() { Flush(); timer.Dispose(); }
}
