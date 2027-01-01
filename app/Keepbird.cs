// Keepbird, the Windows app. It starts the saver (keepbird.js) without a
// console, shows the saved chats and Messenger in one window, and stays as a small icon by
// the clock. Installed by "Keepbird Setup.exe": then node.exe sits next to it, and the
// saved chats and sign-in are kept in %LOCALAPPDATA%\Keepbird.
// Rebuild: app\build.cmd
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Keepbird")]
[assembly: AssemblyProduct("Keepbird")]
[assembly: AssemblyVersion("2.0.0.0")]

static class App {
  static int port = 8790, cdp = 9334, pageTest;
  static string Url { get { return "http://127.0.0.1:" + port + "/"; } }
  static string token, messengerUrl = "https://www.messenger.com/", testHost;
  static NotifyIcon tray;
  static ToolStripMenuItem status, stop;
  static volatile bool everUp, saving;
  static volatile int misses;
  static volatile string savingWho = "", savingAt = "", finished;
  static int busy;
  static Process child; // the saver, when this app started it

  static readonly string Base = AppDomain.CurrentDomain.BaseDirectory;
  static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
  static readonly string OwnNode = Path.Combine(Base, "node.exe");
  static string home = Path.Combine(Local, "Keepbird");

  [STAThread]
  static void Main(string[] args) {
    bool hidden = Array.IndexOf(args, "--no-window") >= 0;
    for (int i = 0; i + 1 < args.Length; i++) // for testing
      if (args[i] == "--port") { port = int.Parse(args[i + 1]); cdp = port + 1; } else if (args[i] == "--home") home = args[i + 1];
      else if (args[i] == "--page-test" && port != 8790) pageTest = int.Parse(args[i + 1]);
      else if (args[i] == "--messenger" && port != 8790) { messengerUrl = args[i + 1]; testHost = new Uri(messengerUrl).Authority; }
    bool first;
    show = new EventWaitHandle(false, EventResetMode.AutoReset, "Keepbird-show-" + port);
    using (new Mutex(true, "Keepbird-" + port, out first)) {
      if (!first) { if (!hidden) { AllowSetForegroundWindow(-1); show.Set(); } return; } // already running: just show it
      SetProcessDPIAware();
      Application.EnableVisualStyles();
      if (Get("") == null && !StartSaver()) return;
      BuildTray();
      var ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
      SynchronizationContext.SetSynchronizationContext(ui);
      showWait = ThreadPool.RegisterWaitForSingleObject(show, delegate { ui.Post(delegate { OpenWindow(); }, null); }, null, -1, false);
      if (!hidden) OpenWindow();
      var t = new System.Windows.Forms.Timer { Interval = 1000 };
      t.Tick += delegate { Tick(); };
      t.Start();
      Application.Run();
      tray.Visible = false;
    }
  }

  static bool StartSaver() {
    string dir = Path.Combine(Base, "chat-saver"), js = Path.Combine(dir, "chat-saver.js");
    if (!File.Exists(js) || !File.Exists(OwnNode)) return Fail("Some files are missing. Run Keepbird Setup again.");
    string a = "\"" + js + "\" --app --port " + port + " --cdp-port " + cdp + " --data \"" + Path.Combine(home, "data") + "\"";
    if (testHost != null) a += " --allow-host " + testHost + " --pace 300 --top-wait 2500 --bottom-wait 1500";
    child = Process.Start(new ProcessStartInfo(OwnNode, a) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = dir });
    return true;
  }
  static bool Fail(string text) { MessageBox.Show(text, "Keepbird", MessageBoxButtons.OK, MessageBoxIcon.Warning); return false; }

  /* ---------- the window ---------- */
  // Two views (WebView2, part of Windows 11): Keepbird's own page fills the window, and
  // Messenger lies on top of its empty area when you're on "Save from Messenger".
  class MainWindow : Form {
    readonly WebView2 page = new WebView2 { Visible = false, DefaultBackgroundColor = Color.FromArgb(0x1a, 0x1a, 0x1a) };
    readonly Label wait = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.FromArgb(0xb0, 0xb3, 0xb8), Text = "Opening…" };
    WebView2 mess; // only made when Messenger is first needed
    Rectangle slot = new Rectangle(76, 76, 900, 640);
    bool ready, shown, wantMess, ghost, max;
    Rectangle back;
    string lastFile; int idle;
    static bool told;
    public MainWindow() {
      float k; using (var g = Graphics.FromHwnd(IntPtr.Zero)) k = g.DpiX / 96f;
      Rectangle area = Screen.PrimaryScreen.WorkingArea;
      Text = "Keepbird"; Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); Font = new Font("Segoe UI", 11f);
      BackColor = Color.FromArgb(0x1a, 0x1a, 0x1a); StartPosition = FormStartPosition.CenterScreen;
      ClientSize = new Size(Math.Min((int)(1360 * k), area.Width - 80), Math.Min((int)(820 * k), area.Height - 80));
      MinimumSize = new Size(Math.Min((int)(620 * k), area.Width), Math.Min((int)(480 * k), area.Height));
      Controls.Add(page); Controls.Add(wait); page.Bounds = ClientRectangle;
      Load();
    }
    protected override void OnResize(EventArgs e) { base.OnResize(e); if (page != null && WindowState != FormWindowState.Minimized) page.Bounds = ClientRectangle; }
    protected override bool ShowWithoutActivation { get { return ghost; } }
    protected override void OnHandleCreated(EventArgs e) {
      base.OnHandleCreated(e);
      int dark = 1, color = 0x1a1a1a; // a title bar in the app's colour
      try { DwmSetWindowAttribute(Handle, 20, ref dark, 4); DwmSetWindowAttribute(Handle, 35, ref color, 4); } catch { }
    }
    static void Lock(CoreWebView2 c, bool own) {
      c.Settings.AreDevToolsEnabled = false; c.Settings.IsStatusBarEnabled = false; c.Settings.IsGeneralAutofillEnabled = false; c.Settings.IsPasswordAutosaveEnabled = false;
      c.PermissionRequested += delegate(object s, CoreWebView2PermissionRequestedEventArgs e) { e.SavesInProfile = false; e.State = own && e.PermissionKind == CoreWebView2PermissionKind.MultipleAutomaticDownloads ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny; }; // more than one export
    }
    new async void Load() {
      try {
        await page.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, Path.Combine(home, "window"), pageTest > 0 ? new CoreWebView2EnvironmentOptions("--remote-debugging-port=" + pageTest) : null));
        var c = page.CoreWebView2; Lock(c, true);
        c.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e) { if (!e.Uri.StartsWith(Url)) e.Cancel = true; }; // only ever shows Keepbird
        c.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; if (e.IsUserInitiated) Outside(e.Uri); }; // links in a chat open in your browser
        c.NavigationCompleted += delegate(object s, CoreWebView2NavigationCompletedEventArgs e) { if (e.IsSuccess) { shown = true; page.Visible = true; wait.Visible = false; page.Focus(); } else if (!shown) ready = true; };
        c.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e) { if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited || e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive) c.Reload(); else Redo(); };
        c.WebMessageReceived += delegate(object s, CoreWebView2WebMessageReceivedEventArgs e) { if (e.Source.StartsWith(Url)) FromPage(e.TryGetWebMessageAsString()); };
        c.DownloadStarting += delegate(object s, CoreWebView2DownloadStartingEventArgs e) { // the page says when a file is ready, instead of Edge's own list
          e.Handled = true; var d = e.DownloadOperation;
          if (pageTest > 0) e.ResultFilePath = Path.Combine(home, "downloads", Path.GetFileName(e.ResultFilePath));
          d.StateChanged += delegate {
            if (d.State == CoreWebView2DownloadState.Completed) { lastFile = d.ResultFilePath; ToPage("saved", Path.GetFileName(lastFile)); }
            else if (d.State == CoreWebView2DownloadState.Interrupted) ToPage("failed", "1");
          };
        };
        ready = true; Go();
      } catch (WebView2RuntimeNotFoundException) { Redo(); Fail("This needs Microsoft Edge WebView2, which is part of Windows 11. Get it from microsoft.com/edge/webview2, then open Keepbird again."); }
      catch (Exception e) { Redo(); Fail("The window couldn't open. Try again from the icon by the clock.\n\n" + e.Message); }
    }
    void Redo() { if (window == this) window = null; Dispose(); } // the next Open makes a new one
    void ToPage(string k, string v) { page.CoreWebView2.PostWebMessageAsJson(new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { k, v } })); }
    void FromPage(string text) {
      var o = new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>; if (o == null) return;
      if (o.ContainsKey("reveal") && lastFile != null && File.Exists(lastFile)) Process.Start("explorer.exe", "/select,\"" + lastFile + "\"");

      if (!o.ContainsKey("view")) return;
      wantMess = (string)o["view"] == "save";
      if (wantMess) { var r = new Rectangle(Convert.ToInt32(o["x"]), Convert.ToInt32(o["y"]), Convert.ToInt32(o["w"]), Convert.ToInt32(o["h"])); if (r.Width > 50 && r.Height > 50) slot = r; }
      if (wantMess && mess == null) OpenMessenger();
      Arrange();
    }
    // Messenger is on top when you're looking at it. While it's saving it stays "visible"
    // underneath, because Messenger stops loading messages in a hidden page.
    public void Arrange() {
      if (mess == null) return;
      if (mess.Bounds != slot) mess.Bounds = slot;
      bool on = (wantMess && !ghost) || saving;
      if (wantMess) mess.BringToFront(); else page.BringToFront();
      if (mess.Visible != on) mess.Visible = on;
      if (on) idle = 0;
    }
    async void OpenMessenger() {
      mess = new WebView2 { Bounds = slot, DefaultBackgroundColor = Color.FromArgb(0x1f, 0x1f, 0x1f) }; Controls.Add(mess);
      try {
        // The saver reads the page through this port, which only this PC can reach.
        var opt = new CoreWebView2EnvironmentOptions("--remote-debugging-port=" + cdp + " --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion");
        await mess.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, Path.Combine(home, "messenger"), opt));
        var c = mess.CoreWebView2; Lock(c, false);
        c.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e) { if (!Facebook(e.Uri)) { e.Cancel = true; if (e.IsUserInitiated) Outside(e.Uri); } };
        c.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; if (Facebook(e.Uri) && !e.Uri.Contains("://l.")) c.Navigate(e.Uri); else if (e.IsUserInitiated) Outside(e.Uri); };
        c.ProcessFailed += delegate { var old = mess; mess = null; if (old != null) { Controls.Remove(old); old.Dispose(); } if (wantMess) OpenMessenger(); };
        using (var r = new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream("signin"))) await c.AddScriptToExecuteOnDocumentCreatedAsync(r.ReadToEnd());
        c.Navigate(messengerUrl); Arrange();
      } catch (Exception) { var old = mess; mess = null; if (old != null) { Controls.Remove(old); old.Dispose(); } Fail("Messenger couldn't open inside Keepbird. Turn Keepbird off from its icon by the clock and open it again."); }
    }
    static bool Facebook(string u) {
      Uri x; if (!Uri.TryCreate(u, UriKind.Absolute, out x)) return false;
      if (testHost != null) return x.Authority == testHost; // a test never reaches the real one
      return u == "about:blank" || x.Scheme == "https" && Regex.IsMatch(x.Host, @"(^|\.)(messenger|facebook|fbsbx)\.com$");
    }
    static void Outside(string u) { Uri x; if (testHost == null && Uri.TryCreate(u, UriKind.Absolute, out x) && (x.Scheme == "https" || x.Scheme == "http")) try { Process.Start(x.AbsoluteUri); } catch { } } // links people sent open in the normal browser

    // Every second: the page may still be waiting for the saver, and saving may have started or ended.
    public async void Go() {
      if (ready && !shown && everUp) { ready = false; page.CoreWebView2.Navigate(Url); }
      if (ghost && !saving) { ghost = false; Hide(); SetStyle(false); Bounds = back; }
      else if (!Visible && saving) Ghost();
      Arrange();
      if (mess != null && mess.CoreWebView2 != null && !mess.Visible && ++idle == 60) try { await mess.CoreWebView2.TrySuspendAsync(); } catch { } // no work in the background
    }
    void SetStyle(bool tool) { int s = GetWindowLong(Handle, -20); SetWindowLong(Handle, -20, tool ? (s | 0x80) & ~0x40000 : (s & ~0x80) | 0x40000); }
    // Closed while saving: the window moves off the screen, without a taskbar button, until it's done.
    void Ghost() {
      if (ghost) return;
      if (Visible) Remember();
      Hide(); WindowState = FormWindowState.Normal; SetStyle(true); ghost = true;
      StartPosition = FormStartPosition.Manual; Location = new Point(-32000, -32000); Show(); Arrange();
    }
    void Remember() { max = WindowState == FormWindowState.Maximized; back = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds; }
    public void Open() {
      if (ghost) { Hide(); ghost = false; SetStyle(false); }
      if (!Visible) { if (back.Width > 0) { StartPosition = FormStartPosition.Manual; Bounds = back; } Show(); if (max) WindowState = FormWindowState.Maximized; }
      if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
      Arrange(); Activate(); SetForegroundWindow(Handle);
      if (shown) ToPage("place", "1");
    }
    protected override void OnFormClosing(FormClosingEventArgs e) {
      if (e.CloseReason != CloseReason.WindowsShutDown && e.CloseReason != CloseReason.ApplicationExitCall) { // X, Alt+F4 or the taskbar
        e.Cancel = true; Remember();
        if (saving) Ghost(); else { Hide(); Arrange(); }
        // Say so once, because Windows can hide the icon behind the ^ arrow.
        if (!told) { told = true; tray.ShowBalloonTip(6000, saving ? "Still saving" : "Still running", "Click this icon by the clock (or behind the ^ arrow) to open Keepbird again.", ToolTipIcon.Info); }
      }
      base.OnFormClosing(e);
    }
    public bool Away { get { return ghost || !Visible || WindowState == FormWindowState.Minimized; } }
  }
  static MainWindow window;
  static EventWaitHandle show; static RegisteredWaitHandle showWait; // "the app was opened again"; static, or .NET cleans them up
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int what, ref int v, int size);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);

  static void OpenWindow() { if (window == null || window.IsDisposed) window = new MainWindow(); window.Open(); }

  static void BuildTray() {
    var menu = new ContextMenuStrip();
    status = new ToolStripMenuItem("Starting…") { Enabled = false };
    var open = new ToolStripMenuItem("Open", null, delegate { OpenWindow(); });
    open.Font = new Font(open.Font, FontStyle.Bold);
    stop = new ToolStripMenuItem("Stop saving", null, delegate { Later(delegate { Post("run", "{\"what\":\"stop\"}"); }); }) { Visible = false };
    var off = new ToolStripMenuItem("Turn off", null, delegate {
      if (saving && MessageBox.Show("It's still saving " + savingWho + ". What's saved so far is kept, and you can continue later.", "Turn off Keepbird?", MessageBoxButtons.OKCancel) != DialogResult.OK) return;
      tray.Visible = false; Later(delegate { Post("quit", "{}"); });
    });
    menu.Items.AddRange(new ToolStripItem[] { status, new ToolStripSeparator(), open, stop, new ToolStripSeparator(), off });
    tray = new NotifyIcon { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath), Text = "Keepbird", ContextMenuStrip = menu, Visible = true };
    tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenWindow(); };
    tray.BalloonTipClicked += delegate { OpenWindow(); };
  }

  static void Tick() {
    if (window != null && !window.IsDisposed) window.Go();
    string s = !everUp ? "Starting…" : saving ? "Saving " + savingWho + savingAt : "Not saving anything now";
    status.Text = s; stop.Visible = saving; tray.Text = s.Length + 12 > 62 ? ("Keepbird: " + s).Substring(0, 62) : "Keepbird: " + s;
    string f = finished; if (f != null) { finished = null; if (window == null || window.IsDisposed || window.Away) tray.ShowBalloonTip(8000, "Done saving", f, ToolTipIcon.Info); }
    if (child != null ? child.HasExited : misses >= 4) { // turned off from the page, or it couldn't start
      if (!everUp && (child == null || child.ExitCode != 0)) Fail("Keepbird couldn't start. Try opening it again, or run Keepbird Setup again.");
      Application.Exit(); return;
    }
    Later(Poll);
  }
  static void Later(ThreadStart f) { ThreadPool.QueueUserWorkItem(delegate { try { f(); } catch { } }); }

  static void Poll() {
    if (Interlocked.Exchange(ref busy, 1) == 1) return;
    try {
      string json = Get("api/state");
      if (json == null) { misses++; return; }
      var o = (Dictionary<string, object>)new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.DeserializeObject(json);
      var l = o["live"] as Dictionary<string, object>;
      bool now = l != null && (bool)l["running"];
      if (now) {
        savingWho = (string)l["title"]; if (savingWho == "") savingWho = "a chat";
        savingAt = l["at"] == null ? "" : ", at " + new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(Convert.ToDouble(l["at"])).ToLocalTime().ToString("MMM d, yyyy", System.Globalization.CultureInfo.InvariantCulture);
      } else if (saving && l != null) finished = savingWho + ": " + l["note"];
      saving = now; misses = 0; everUp = true;
    } finally { busy = 0; }
  }

  static HttpWebRequest Request(string path) {
    var r = (HttpWebRequest)WebRequest.Create(Url + path);
    r.Proxy = null; r.Timeout = 4000; r.KeepAlive = false;
    return r;
  }
  static string Read(HttpWebRequest r) { using (var a = r.GetResponse()) using (var s = new StreamReader(a.GetResponseStream(), Encoding.UTF8)) return s.ReadToEnd(); }
  static void Login() { token = Regex.Match(Read(Request("")), "TOKEN = \"(\\w+)\"").Groups[1].Value; }
  static string Get(string path) {
    for (int i = 0; i < 2; i++) {
      try {
        if (path == "") return Read(Request(""));
        if (token == null) Login();
        var r = Request(path); r.Headers["X-Token"] = token; return Read(r);
      } catch (WebException) { token = null; } // off, or restarted with a new token
    }
    return null;
  }
  static void Post(string name, string body) {
    if (token == null) Login();
    var r = Request("api/" + name); r.Method = "POST"; r.Headers["X-Token"] = token;
    byte[] b = Encoding.UTF8.GetBytes(body); r.ContentLength = b.Length;
    using (var s = r.GetRequestStream()) s.Write(b, 0, b.Length);
    Read(r);
  }
}
