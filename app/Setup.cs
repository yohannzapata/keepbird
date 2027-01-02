// Keepbird Setup. Installs for the signed-in Windows user only (no administrator needed):
//   program   %LOCALAPPDATA%\Programs\Keepbird
//   your data %LOCALAPPDATA%\Keepbird   (saved chats, pictures, sign-in)
// The same code, built with UNINSTALL defined, is the uninstaller. Rebuild: build.cmd
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Management;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyVersion("2.8.0.0")]
[assembly: AssemblyProduct("Keepbird")]
#if UNINSTALL
[assembly: AssemblyTitle("Remove Keepbird")]
#else
[assembly: AssemblyTitle("Keepbird Setup")]
#endif

static class Setup {
  const string Name = "Keepbird", Version = "2.8";
  // Everything that gets installed; removing deletes exactly these.
  static readonly string[] Files = { "Keepbird.exe", "node.exe", "Uninstall.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "WebView2-LICENSE.txt",
    "chat-saver\\chat-saver.js", "chat-saver\\reader.js", "chat-saver\\bundle.js", "chat-saver\\updater.js", "chat-saver\\app\\icon.png", "chat-saver\\viewer\\app.html", "chat-saver\\viewer\\app.css", "chat-saver\\viewer\\app.js", "chat-saver\\viewer\\paper.css", "chat-saver\\viewer\\lib.js" };
  static string prog, home, desktop, menu, startup, regName = "Keepbird", from, testArgs = "";
  static int port = 8790;
  static bool silent;
  static string AppExe { get { return Path.Combine(prog, Files[0]); } }
  static string Lnk(string dir) { return Path.Combine(dir, Name + ".lnk"); }
  static string RegPath { get { return "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" + regName; } }

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  [STAThread]
  static int Main(string[] args) {
    string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    prog = Path.Combine(local, "Programs\\" + Name); home = Path.Combine(local, Name);
    desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
    menu = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
    startup = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
    from = AppDomain.CurrentDomain.BaseDirectory;
    string shot = null, look = null, test = null; bool autoStart = true, icon = true, wipe = false, second = false, update = false, open = false;
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--second") second = true;
      else if (args[i] == "--silent") silent = true;
      else if (args[i] == "--update") update = true; // started by the app itself
      else if (args[i] == "--show") open = true;
      else if (args[i] == "--no-startup") autoStart = false;
      else if (args[i] == "--wipe") wipe = true;
      else if (args[i] == "--test") test = args[++i];      // everything goes in this folder instead
      else if (args[i] == "--port") port = int.Parse(args[++i]);
      else if (args[i] == "--from") from = args[++i];
      else if (args[i] == "--shot") shot = args[++i];
      else if (args[i] == "--look") look = args[++i];
    }
    if (test != null) {
      if (port == 8790) return 2;
      prog = test + "\\Programs\\" + Name; home = test + "\\" + Name; desktop = test + "\\Desktop"; menu = test + "\\Menu"; startup = test + "\\Startup"; regName = "Keepbird-test";
      foreach (string d in new[] { desktop, menu, startup }) Directory.CreateDirectory(d);
      testArgs = " --home \"" + home + "\" --port " + port;
    }
#if UNINSTALL
    if (!second) { // a program can't delete itself, so carry on from a copy
      string copy = Path.Combine(Path.GetTempPath(), "Remove Keepbird.exe");
      File.Copy(Application.ExecutablePath, copy, true);
      var a = new StringBuilder("--second"); foreach (string x in args) a.Append(" \"" + x + "\"");
      Process.Start(new ProcessStartInfo(copy, a.ToString()) { UseShellExecute = false, WorkingDirectory = Path.GetTempPath() });
      return 0;
    }
#endif
    if (update) { autoStart = File.Exists(Lnk(startup)); icon = File.Exists(Lnk(desktop)); } // as they were
    if (silent) {
      try {
#if UNINSTALL
        Remove(wipe, Console.WriteLine);
#else
        Install(autoStart, icon, Console.WriteLine); Process.Start(new ProcessStartInfo(AppExe, (open ? "" : "--no-window") + testArgs) { UseShellExecute = false });
#endif
        return 0;
      } catch (Exception e) {
        Console.WriteLine("ERROR " + e.Message);
        if (update) try { File.WriteAllText(Path.Combine(home, "data\\update-error.txt"), e.ToString()); Until(20, delegate { return Using("Name='Keepbird.exe'", prog).Count == 0; }); Process.Start(new ProcessStartInfo(AppExe, (open ? "" : "--no-window") + testArgs) { UseShellExecute = false }); } catch { } // the app must not stay closed
        return 1;
      }
    }
    SetProcessDPIAware();
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    Form f = Build();
    if (shot != null) { f.Show(); if (look != null) show(look); Application.DoEvents(); Thread.Sleep(500); Application.DoEvents(); using (var b = new Bitmap(f.Width, f.Height)) { f.DrawToBitmap(b, new Rectangle(0, 0, f.Width, f.Height)); b.Save(shot); } return 0; }
    Application.Run(f);
    return 0;
  }

  static string OldData { get { return Path.Combine(from, "chat-saver\\data"); } }
  static string Data { get { return Path.Combine(home, "data"); } }
  static bool Bring { get { return !Directory.Exists(Data) && Directory.Exists(Path.Combine(OldData, "chats")); } }

  /* ---------- the window, drawn to look like the app ---------- */
  static readonly Color Surface = C(0x1f1f1f), Raised = C(0x2e2e2e), Ink = C(0xe4e6eb), Muted = C(0xb0b3b8), Blue = C(0x0070f6), Line = C(0x3e4042);
  static Color C(int rgb) { return Color.FromArgb(255, Color.FromArgb(rgb)); }
  static float K = 1;
  static int Z(float n) { return (int)Math.Round(n * K); }
  static GraphicsPath Round(RectangleF r, float d) {
    var p = new GraphicsPath(); d = Math.Min(d, Math.Min(r.Width, r.Height));
    p.AddArc(r.X, r.Y, d, d, 180, 90); p.AddArc(r.Right - d, r.Y, d, d, 270, 90); p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); p.AddArc(r.X, r.Bottom - d, d, d, 90, 90); p.CloseFigure(); return p;
  }
  static void Fill(Graphics g, Color c, RectangleF r, float radius) { g.SmoothingMode = SmoothingMode.AntiAlias; using (var b = new SolidBrush(c)) using (var p = Round(r, radius * 2)) g.FillPath(b, p); }
  static void Ring(Graphics g, Control c, float radius) { var r = new RectangleF(1, 1, c.Width - 3, c.Height - 3); g.SmoothingMode = SmoothingMode.AntiAlias; using (var n = new Pen(C(0x75b6ff), Z(2))) using (var p = Round(r, radius * 2)) g.DrawPath(n, p); }
  const TextFormatFlags Mid = TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding;

  class Btn : Button {
    public Color Back = Blue; public bool Cross; bool over, down;
    public Btn() { SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true); Cursor = Cursors.Hand; }
    protected override void OnMouseEnter(EventArgs e) { over = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { over = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnMouseDown(MouseEventArgs e) { down = true; Invalidate(); base.OnMouseDown(e); }
    protected override void OnMouseUp(MouseEventArgs e) { down = false; Invalidate(); base.OnMouseUp(e); }
    protected override void OnPaint(PaintEventArgs e) {
      var g = e.Graphics; g.Clear(Parent.BackColor); float rad = Cross ? Height / 2f : Z(8);
      Color c = !Enabled ? Raised : down ? ControlPaint.Dark(Back, 0.02f) : over ? ControlPaint.Light(Back, 0.15f) : Back;
      Fill(g, c, new RectangleF(0, 0, Width - 1, Height - 1), rad);
      if (Cross) { float m = Width * 0.36f; using (var p = new Pen(Enabled ? Ink : Line, Z(2)) { StartCap = LineCap.Round, EndCap = LineCap.Round }) { g.DrawLine(p, m, m, Width - 1 - m, Height - 1 - m); g.DrawLine(p, Width - 1 - m, m, m, Height - 1 - m); } }
      else TextRenderer.DrawText(g, Text, Font, ClientRectangle, Enabled ? Color.White : Muted, Mid);
      if (Focused && ShowFocusCues) Ring(g, this, rad);
    }
  }
  // A whole row you can click, with a switch on the right.
  class Switch : CheckBox {
    public string Sub = ""; public Font Small; bool over;
    public Switch() { SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true); AutoSize = false; Cursor = Cursors.Hand; }
    protected override void OnMouseEnter(EventArgs e) { over = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { over = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnPaint(PaintEventArgs e) {
      var g = e.Graphics; g.Clear(Parent.BackColor);
      Fill(g, over ? C(0x373737) : Raised, new RectangleF(0, 0, Width - 1, Height - 1), Z(10));
      var f = TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding; int w = Width - Z(90);
      TextRenderer.DrawText(g, Text, Font, new Rectangle(Z(16), Z(10), w, Z(22)), Ink, f);
      TextRenderer.DrawText(g, Sub, Small, new Rectangle(Z(16), Z(32), w, Z(20)), Muted, f);
      float sw = Z(42), sh = Z(24), x = Width - sw - Z(16), y = (Height - sh) / 2f, pad = Z(3), dot = sh - 2 * pad;
      Fill(g, Checked ? Blue : C(0x5a5c5f), new RectangleF(x, y, sw, sh), sh / 2);
      using (var b = new SolidBrush(Color.White)) g.FillEllipse(b, Checked ? x + sw - pad - dot : x + pad, y + pad, dot, dot);
      if (Focused && ShowFocusCues) Ring(g, this, Z(10));
    }
  }
  class Bar : Control {
    public float At; public readonly System.Windows.Forms.Timer Tick = new System.Windows.Forms.Timer { Interval = 16 };
    public Bar() { SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true); Tick.Tick += delegate { At = (At + 0.012f) % 1.4f; Invalidate(); }; }
    protected override void OnPaint(PaintEventArgs e) {
      var g = e.Graphics; g.Clear(Parent.BackColor); var all = new RectangleF(0, 0, Width - 1, Height - 1);
      Fill(g, Raised, all, Height / 2f);
      using (var p = Round(all, Height)) { g.SetClip(p); Fill(g, Blue, new RectangleF((At - 0.4f) * Width, 0, Width * 0.4f, Height - 1), Height / 2f); g.ResetClip(); }
    }
  }

  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int what, ref int v, int size);
  [DllImport("user32.dll")] static extern bool ReleaseCapture();
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, int m, IntPtr a, IntPtr b);
  static Action<string> show; // "busy", "done" or an error text

  static Form Build() {
    using (var g = Graphics.FromHwnd(IntPtr.Zero)) K = g.DpiX / 96f;
#if UNINSTALL
    int H = 382;
#else
    int H = 446;
#endif
    const string face = "Segoe UI";
    var f = new Form { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.CenterScreen, ClientSize = new Size(Z(460), Z(H)), BackColor = Surface, ForeColor = Ink, Font = new Font(face, 10.5f), Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) };
    f.HandleCreated += delegate { int v = 2; try { DwmSetWindowAttribute(f.Handle, 33, ref v, 4); } catch { } }; // rounded corners on Windows 11
    var pic = new PictureBox { Bounds = new Rectangle(Z(186), Z(36), Z(88), Z(88)), SizeMode = PictureBoxSizeMode.Zoom };
    using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("icon")) if (s != null) pic.Image = new Bitmap(s);
    var title = new Label { Font = new Font(face, 18f, FontStyle.Bold), TextAlign = ContentAlignment.MiddleCenter, Bounds = new Rectangle(Z(24), Z(134), Z(412), Z(36)) };
    var text = new Label { ForeColor = Muted, TextAlign = ContentAlignment.TopCenter, Bounds = new Rectangle(Z(32), Z(174), Z(396), Z(66)) };
    var small = new Font(face, 9f); var strong = new Font(face, 10.5f, FontStyle.Bold);
    var one = new Switch { Small = small, Font = strong, Bounds = new Rectangle(Z(24), Z(244), Z(412), Z(60)) };
    var two = new Switch { Small = small, Font = strong, Bounds = new Rectangle(Z(24), Z(310), Z(412), Z(60)), Text = "Desktop icon", Sub = "Put Keepbird on your desktop", Checked = true };
    var bar = new Bar { Bounds = new Rectangle(Z(70), Z(270), Z(320), Z(8)), Visible = false };
    var go = new Btn { Font = strong, Bounds = new Rectangle(Z(24), Z(H - 60), Z(412), Z(40)) };
    var no = new Btn { Cross = true, Back = Raised, Bounds = new Rectangle(Z(412), Z(12), Z(36), Z(36)), AccessibleName = "Close", DialogResult = DialogResult.None };
    f.Controls.AddRange(new Control[] { go, one, two, no, bar, pic, title, text });
    f.AcceptButton = go; f.CancelButton = no;
    MouseEventHandler drag = delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) { ReleaseCapture(); SendMessage(f.Handle, 0xA1, (IntPtr)2, IntPtr.Zero); } };
    f.MouseDown += drag; pic.MouseDown += drag; title.MouseDown += drag; text.MouseDown += drag;
    bool working = false, done = false;
    no.Click += delegate { f.Close(); };
    f.FormClosing += delegate(object s, FormClosingEventArgs e) { if (working) e.Cancel = true; };
#if UNINSTALL
    f.Text = "Remove Keepbird"; title.Text = "Remove Keepbird?"; go.Text = "Remove"; go.Back = C(0xe41e3f); two.Visible = false;
    text.Text = "Your saved chats stay on this PC\nunless you switch this on.";
    one.Text = "Delete my saved chats too"; one.Sub = "Every chat and picture saved on this PC";
#else
    f.Text = "Keepbird Setup"; title.Text = "Keepbird"; go.Text = Directory.Exists(prog) ? "Update" : "Install";
    text.Text = Bring ? "Your saved chats and pictures come along.\nYou'll sign in to Messenger once more." : Directory.Exists(Data) ? "Your saved chats stay as they are." : "Keep a copy of your Messenger chats\non this PC.";
    one.Text = "Keep it running"; one.Sub = "Start hidden when I turn on my PC"; one.Checked = true;
#endif
    show = delegate(string m) {
      if (m == "busy") { working = true; go.Visible = no.Enabled = one.Visible = two.Visible = false; bar.Visible = true; bar.Tick.Start(); return; }
      working = false; bar.Tick.Stop(); bar.Visible = false; go.Visible = no.Enabled = true; go.Focus();
      if (m != "done") { title.Text = "That didn't work"; text.Text = m; go.Text = "Try again"; return; }
      done = true;
#if UNINSTALL
      title.Text = "Removed"; text.Text = "Keepbird is gone from this PC."; go.Text = "Close"; go.Back = Blue;
#else
      title.Text = "You're all set"; text.Text = "Keepbird is opening now. Closing its window doesn't\nstop it: look for its icon by the clock."; go.Text = "Done";
#endif
    };
    go.Click += delegate {
      if (done) { f.Close(); return; }
      bool a = one.Checked, b = two.Checked;
      show("busy");
      var t = new Thread(delegate() {
        string end = "done";
        Action<string> say = delegate(string m) { f.BeginInvoke((Action)delegate { text.Text = m; }); };
        try {
#if UNINSTALL
          Remove(a, say);
#else
          Install(a, b, say); Process.Start(new ProcessStartInfo(AppExe, testArgs) { UseShellExecute = false });
#endif
        } catch (Exception e) { end = e.Message; }
        f.BeginInvoke((Action)delegate { show(end); });
      }) { IsBackground = true };
      t.SetApartmentState(ApartmentState.STA); t.Start();
    };
    return f;
  }

  /* ---------- turning off whatever is running ---------- */
  // An app that's just turning off can drop the line halfway: that's always a WebException here.
  static string Http(string path, string token) {
    try { return Ask(path, token); } catch (WebException) { throw; } catch (Exception e) { throw new WebException(e.Message, WebExceptionStatus.ConnectionClosed); }
  }
  static string Ask(string path, string token) {
    var r = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/" + path);
    r.Proxy = null; r.Timeout = 4000; r.KeepAlive = false;
    if (token != null) { r.Method = "POST"; r.Headers["X-Token"] = token; byte[] b = Encoding.UTF8.GetBytes("{}"); r.ContentLength = b.Length; using (var s = r.GetRequestStream()) s.Write(b, 0, b.Length); }
    using (var a = r.GetResponse()) using (var s = new StreamReader(a.GetResponseStream(), Encoding.UTF8)) return s.ReadToEnd();
  }
  static bool Until(int seconds, Func<bool> ok) { for (int i = 0; i < seconds * 4; i++) { if (ok()) return true; Thread.Sleep(250); } return ok(); }
  static bool Quiet() { try { Http("", null); return false; } catch (WebException e) { return e.Status == WebExceptionStatus.ConnectFailure; } }
  static List<int> Using(string sql, string part) {
    var ids = new List<int>();
    using (var q = new ManagementObjectSearcher("SELECT ProcessId, CommandLine, ExecutablePath FROM Win32_Process WHERE " + sql))
      foreach (ManagementObject o in q.Get()) if (((o["CommandLine"] ?? "") + "|" + (o["ExecutablePath"] ?? "")).IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0) ids.Add(Convert.ToInt32(o["ProcessId"]));
    return ids;
  }
  static void StopApp() {
    bool asked = false; int odd = 0;
    // It finishes what it's doing before it stops. It may also be turning off already.
    if (!Until(60, delegate {
      if (Quiet()) return true; if (asked) return false;
      try { var m = Regex.Match(Http("", null), "TOKEN = \"(\\w+)\""); if (!m.Success) { if (++odd < 16) return false; throw new Exception("The old Chat Saver is still open. Close its Messenger window (the one in Chrome), wait a moment and try again."); } Http("api/quit", m.Groups[1].Value); asked = true; } catch (WebException) { }
      return false;
    })) throw new Exception("Keepbird is still busy. Turn it off from its icon by the clock, then try again.");
    // Everything is saved by now, so an app that lingers (say, showing a message) can be ended.
    End("Keepbird.exe", prog, 6);
    End("node.exe", prog, 5); // if it was still starting
    // Its Messenger and PDF browsers can take a while to let go of their files. Only the ones using this folder are touched.
    End("msedgewebview2.exe", home + "\\", 15); End("chrome.exe", home + "\\pdf", 5); End("msedge.exe", home + "\\pdf", 5);
  }
  static void End(string exe, string part, int seconds) {
    string q = "Name='" + exe + "'";
    if (!Until(seconds, delegate { return Using(q, part).Count == 0; })) foreach (int id in Using(q, part)) try { Process.GetProcessById(id).Kill(); } catch { }
  }

#if !UNINSTALL
  static void Unpack(string res, string to, bool gz) {
    Directory.CreateDirectory(Path.GetDirectoryName(to));
    using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream(res)) {
      if (s == null) throw new Exception("This setup file is damaged. Get a new copy.");
      string tmp = to + ".new";
      using (var o = File.Create(tmp)) { if (gz) using (var g = new GZipStream(s, CompressionMode.Decompress)) g.CopyTo(o); else s.CopyTo(o); }
      Until(8, delegate { try { File.Delete(to); return true; } catch { return false; } });
      File.Move(tmp, to);
    }
  }
  static void Shortcut(string file, string args) {
    dynamic sh = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
    dynamic k = sh.CreateShortcut(file);
    k.TargetPath = AppExe; k.Arguments = args; k.WorkingDirectory = prog; k.Description = "Keep a copy of your Messenger chats"; k.Save();
  }
  static void Copy(string a, string b, string more) {
    var p = Process.Start(new ProcessStartInfo("robocopy.exe", "\"" + a + "\" \"" + b + "\" /E /MT:8 /R:4 /W:2 /NP /NFL /NDL /NJH /NJS" + more) { UseShellExecute = false, CreateNoWindow = true });
    p.WaitForExit();
    if (p.ExitCode >= 8) throw new Exception("Your saved chats couldn't be copied. Nothing was lost. Check that the disk isn't full, then try again.");
  }

  // Profile pictures Tickbird already has for the chats saved here; the rest come from Messenger.
  static void Pictures(string data) {
    foreach (string d in new[] { Path.Combine(from, "message-scheduler\\data\\pics"), Path.Combine(Path.GetDirectoryName(home), "Tickbird\\data\\pics") }) {
      if (!Directory.Exists(d)) continue;
      foreach (string c in Directory.GetFiles(Path.Combine(data, "chats"), "*.json"))
        foreach (string n in new[] { "_0", "_1" }) {
          string p = Path.GetFileNameWithoutExtension(c) + n;
          if (File.Exists(Path.Combine(d, p))) { Directory.CreateDirectory(Path.Combine(data, "pics")); File.Copy(Path.Combine(d, p), Path.Combine(data, "pics", p), true); }
        }
    }
  }

  static void Install(bool autoStart, bool icon, Action<string> say) {
    say("Getting ready…");
    bool bring = Bring;
    StopApp();
    if (bring) {
      say("Bringing over your saved chats and pictures.\nThis can take a few minutes…");
      string tmp = Data + ".new"; // only becomes the real folder once all of it is there
      if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
      Copy(OldData, tmp, " /XF *.tmp *.log");
      if (Directory.GetFiles(Path.Combine(tmp, "chats"), "*.json").Length != Directory.GetFiles(Path.Combine(OldData, "chats"), "*.json").Length) throw new Exception("Not all saved chats were copied. Nothing was lost. Try again.");
      try { Pictures(tmp); } catch { } // only a nicety
      Directory.Move(tmp, Data);
    }
    say("Installing…");
    for (int i = 0; i < Files.Length; i++) Unpack(Files[i], Path.Combine(prog, Files[i]), i == 1);
    Directory.CreateDirectory(home);
    Shortcut(Lnk(menu), "");
    if (icon) Shortcut(Lnk(desktop), "");
    if (autoStart) Shortcut(Lnk(startup), "--no-window"); else File.Delete(Lnk(startup));
    using (var r = Registry.CurrentUser.CreateSubKey(RegPath)) {
      r.SetValue("DisplayName", Name); r.SetValue("DisplayVersion", Version); r.SetValue("Publisher", Name); r.SetValue("DisplayIcon", AppExe);
      r.SetValue("InstallLocation", prog); r.SetValue("UninstallString", "\"" + Path.Combine(prog, Files[2]) + "\"");
      r.SetValue("EstimatedSize", 92000, RegistryValueKind.DWord); r.SetValue("NoModify", 1, RegistryValueKind.DWord); r.SetValue("NoRepair", 1, RegistryValueKind.DWord);
    }
    say("Done.");
  }
#else
  static void Remove(bool wipe, Action<string> say) {
    say("Turning it off…");
    StopApp();
    say("Removing…");
    foreach (string d in new[] { desktop, menu, startup }) File.Delete(Lnk(d));
    foreach (string f in Files) {
      string p = Path.Combine(prog, f);
      if (!Until(10, delegate { try { if (File.Exists(p)) File.Delete(p); return true; } catch { return false; } })) throw new Exception("Some files are still in use. Restart the PC and try again.");
    }
    foreach (string d in new[] { "chat-saver\\app", "chat-saver\\viewer", "chat-saver", "" }) try { Directory.Delete(Path.Combine(prog, d)); } catch { } // only if empty
    if (!wipe) foreach (string d in new[] { "messenger", "window", "pdf" }) { string p = Path.Combine(home, d); Until(10, delegate { try { if (Directory.Exists(p)) Directory.Delete(p, true); return true; } catch { return false; } }); }
    if (wipe && Directory.Exists(home) && !Until(15, delegate { try { Directory.Delete(home, true); return true; } catch { return !Directory.Exists(home); } })) throw new Exception("Your saved chats are still in use. Restart the PC and try again.");
    Registry.CurrentUser.DeleteSubKeyTree(RegPath, false);
    say("Done.");
  }
#endif
}
