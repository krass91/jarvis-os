// JarvisOS Windows helper - compiled on the fly by server.js with the built-in .NET Framework csc.exe
// Commands:
//   list-apps <iconsDir>
//   launch <file> [args] [workdir]
//   list-windows <iconsDir>
//   window <focus|minimize|maximize|close> <hwnd>

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32;

class JarvisHelper
{
    // ---------------- Shell link (COM) ----------------
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLink { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, int dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010b-0000-0000-C000-000000000046")]
    interface IPersistFile
    {
        void GetClassID(out Guid pClassID);
        [PreserveSig] int IsDirty();
        void Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
        void Save([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, bool fRemember);
        void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string pszFileName);
        void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string ppszFileName);
    }

    class LinkInfo
    {
        public string Target = "";
        public string Args = "";
        public string WorkDir = "";
        public string IconPath = "";
        public int IconIndex = 0;
    }

    static LinkInfo ReadShortcut(string lnkPath)
    {
        LinkInfo info = new LinkInfo();
        try
        {
            IShellLinkW link = (IShellLinkW)new ShellLink();
            ((IPersistFile)link).Load(lnkPath, 0);
            StringBuilder sb = new StringBuilder(1024);
            link.GetPath(sb, sb.Capacity, IntPtr.Zero, 4);
            info.Target = Environment.ExpandEnvironmentVariables(sb.ToString());
            sb = new StringBuilder(2048);
            link.GetArguments(sb, sb.Capacity);
            info.Args = sb.ToString();
            sb = new StringBuilder(1024);
            link.GetWorkingDirectory(sb, sb.Capacity);
            info.WorkDir = Environment.ExpandEnvironmentVariables(sb.ToString());
            sb = new StringBuilder(1024);
            int idx;
            link.GetIconLocation(sb, sb.Capacity, out idx);
            info.IconPath = Environment.ExpandEnvironmentVariables(sb.ToString());
            info.IconIndex = idx;
        }
        catch { }
        return info;
    }

    // ---------------- Win32 ----------------
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern uint ExtractIconEx(string lpszFile, int nIconIndex, IntPtr[] phiconLarge, IntPtr[] phiconSmall, uint nIcons);

    [DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr hIcon);

    [DllImport("user32.dll")]
    static extern IntPtr CopyIcon(IntPtr hIcon);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [StructLayout(LayoutKind.Sequential)]
    struct DWM_THUMBNAIL_PROPERTIES
    {
        public uint dwFlags;
        public RECT rcDestination;
        public RECT rcSource;
        public byte opacity;
        [MarshalAs(UnmanagedType.Bool)] public bool fVisible;
        [MarshalAs(UnmanagedType.Bool)] public bool fSourceClientAreaOnly;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SIZE { public int cx; public int cy; }

    [DllImport("dwmapi.dll")]
    static extern int DwmRegisterThumbnail(IntPtr hwndDestination, IntPtr hwndSource, out IntPtr phThumbnailId);
    [DllImport("dwmapi.dll")]
    static extern int DwmUnregisterThumbnail(IntPtr hThumbnailId);
    [DllImport("dwmapi.dll")]
    static extern int DwmUpdateThumbnailProperties(IntPtr hThumbnailId, ref DWM_THUMBNAIL_PROPERTIES ptnProperties);
    [DllImport("dwmapi.dll")]
    static extern int DwmQueryThumbnailSourceSize(IntPtr hThumbnail, out SIZE pSize);

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    // ---------------- JSON helpers ----------------
    static string J(string s)
    {
        if (s == null) return "\"\"";
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append("\"");
        return sb.ToString();
    }

    static string Md5(string s, int len)
    {
        using (MD5 md5 = MD5.Create())
        {
            byte[] hash = md5.ComputeHash(Encoding.UTF8.GetBytes(s));
            StringBuilder sb = new StringBuilder();
            foreach (byte b in hash) sb.Append(b.ToString("x2"));
            return sb.ToString(0, len);
        }
    }

    // ---------------- Icon extraction ----------------
    static string ExtractIconsDir = "";

    static string SaveIconFromHandle(IntPtr hIcon, string key)
    {
        if (hIcon == IntPtr.Zero) return "";
        try
        {
            string file = Md5(key.ToLowerInvariant(), 16) + ".png";
            string path = Path.Combine(ExtractIconsDir, file);
            if (!File.Exists(path))
            {
                using (Icon ic = Icon.FromHandle(hIcon))
                using (Bitmap bmp = new Bitmap(64, 64, PixelFormat.Format32bppArgb))
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.Transparent);
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.SmoothingMode = SmoothingMode.HighQuality;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawIcon(ic, new Rectangle(0, 0, 64, 64));
                    bmp.Save(path, ImageFormat.Png);
                }
            }
            return file;
        }
        catch { return ""; }
        finally { DestroyIcon(hIcon); }
    }

    static string IconFromResource(string file, int index, string key)
    {
        if (string.IsNullOrEmpty(file) || !File.Exists(file)) return "";
        string cached = Path.Combine(ExtractIconsDir, Md5(key.ToLowerInvariant(), 16) + ".png");
        if (File.Exists(cached)) return Path.GetFileName(cached);
        try
        {
            IntPtr[] large = new IntPtr[1];
            IntPtr[] small = new IntPtr[1];
            uint n = ExtractIconEx(file, index, large, small, 1);
            if (small[0] != IntPtr.Zero) DestroyIcon(small[0]);
            if (n > 0 && large[0] != IntPtr.Zero) return SaveIconFromHandle(large[0], key);
        }
        catch { }
        return "";
    }

    static string IconAssociated(string file, string key)
    {
        if (string.IsNullOrEmpty(file) || !File.Exists(file)) return "";
        string cached = Path.Combine(ExtractIconsDir, Md5(key.ToLowerInvariant(), 16) + ".png");
        if (File.Exists(cached)) return Path.GetFileName(cached);
        try
        {
            using (Icon ic = Icon.ExtractAssociatedIcon(file))
            {
                if (ic == null) return "";
                IntPtr copy = CopyIcon(ic.Handle);
                return SaveIconFromHandle(copy, key);
            }
        }
        catch { return ""; }
    }

    static string ParseIconLocation(string iconLocation, out int index)
    {
        index = 0;
        if (string.IsNullOrEmpty(iconLocation)) return "";
        string s = Environment.ExpandEnvironmentVariables(iconLocation.Trim());
        int comma = s.LastIndexOf(',');
        if (comma > 1 && comma > s.LastIndexOf('\\'))
        {
            string num = s.Substring(comma + 1).Trim();
            int n;
            if (int.TryParse(num, out n)) { index = n; s = s.Substring(0, comma).Trim(); }
        }
        if (s.StartsWith("\"") && s.EndsWith("\"") && s.Length > 2) s = s.Substring(1, s.Length - 2);
        return s;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SHFILEINFO
    {
        public IntPtr hIcon;
        public int iIcon;
        public uint dwAttributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szDisplayName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)]
        public string szTypeName;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern int SHParseDisplayName(string pszName, IntPtr pbc, out IntPtr ppidl, uint sfgaoIn, out uint psfgaoOut);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SHGetFileInfo(IntPtr pidl, uint dwFileAttributes, ref SHFILEINFO psfi, uint cbFileInfo, uint uFlags);

    [DllImport("ole32.dll")]
    static extern void CoTaskMemFree(IntPtr pv);

    static string IconFromAppsFolder(string appId)
    {
        string key = "uwp|" + appId.ToLowerInvariant();
        string cached = Path.Combine(ExtractIconsDir, Md5(key, 16) + ".png");
        if (File.Exists(cached)) return Path.GetFileName(cached);
        IntPtr pidl = IntPtr.Zero;
        try
        {
            uint attrs;
            int hr = SHParseDisplayName("shell:AppsFolder\\" + appId, IntPtr.Zero, out pidl, 0, out attrs);
            if (hr != 0 || pidl == IntPtr.Zero) return "";
            SHFILEINFO sfi = new SHFILEINFO();
            IntPtr res = SHGetFileInfo(pidl, 0, ref sfi, (uint)Marshal.SizeOf(typeof(SHFILEINFO)), 0x100 | 0x8); // SHGFI_ICON | SHGFI_PIDL
            if (res != IntPtr.Zero && sfi.hIcon != IntPtr.Zero) return SaveIconFromHandle(sfi.hIcon, key);
        }
        catch { }
        finally { if (pidl != IntPtr.Zero) CoTaskMemFree(pidl); }
        return "";
    }

    class StartApp
    {
        public string Name = "";
        public string AppId = "";
    }

    static List<StartApp> GetStartApps()
    {
        List<StartApp> list = new List<StartApp>();
        try
        {
            string script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress";
            string enc = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
            ProcessStartInfo psi = new ProcessStartInfo("powershell.exe", "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + enc);
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.CreateNoWindow = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            using (Process p = Process.Start(psi))
            {
                string json = p.StandardOutput.ReadToEnd();
                p.WaitForExit(20000);
                if (string.IsNullOrEmpty(json)) return list;
                JavaScriptSerializer js = new JavaScriptSerializer();
                js.MaxJsonLength = 8 * 1024 * 1024;
                object parsed = js.DeserializeObject(json);
                object[] arr = parsed as object[];
                if (arr == null) arr = new object[] { parsed };
                foreach (object o in arr)
                {
                    Dictionary<string, object> d = o as Dictionary<string, object>;
                    if (d == null) continue;
                    string nm = d.ContainsKey("Name") ? Convert.ToString(d["Name"]) : "";
                    string id = d.ContainsKey("AppID") ? Convert.ToString(d["AppID"]) : "";
                    if (nm != "" && id != "") list.Add(new StartApp { Name = nm.Trim(), AppId = id.Trim() });
                }
            }
        }
        catch { }
        return list;
    }

    // ---------------- list-apps ----------------
    static readonly Regex SkipNameRegex = new Regex(
        @"(?i)(uninstall|unins\d|readme|release notes|license|documentation|^help\b|website|visit |support website|^repair\b|^modify\b|^remove\b|safe mode|debug|troubleshoot|^run\b|command prompt|administrative|startup|what'?s new|check for updates|user guide|manual|^about\b|create restore|reinstall|backup|^register\b|module docs|install additional tools|application verifier|app cert kit|windows software development kit|desktop runtime|compatibility mode)",
        RegexOptions.Compiled);

    static readonly Regex BadTargetRegex = new Regex(
        @"(?i)(unins\d*\.exe|uninstall.*\.exe|msiexec\.exe|setup\.exe|install.*\.exe|repair.*\.exe|readme|\.chm$|\.txt$|\.html?$|\.pdf$|\.url$|python-[\d.]+-amd64\.exe|windowsdesktop-runtime.*\.exe|onedrive\.app\.exe|appcertui\.exe|appverif\.exe)",
        RegexOptions.Compiled);

    static readonly Regex VersionNameRegex = new Regex(@"(?i)(\d+\.\d+|\bv?\d{1,3}\b|\(\d|\(x64\)|\(x86\)|\(64-bit\)|\(32-bit\))", RegexOptions.Compiled);

    class AppEntry
    {
        public string Id;
        public string Name;
        public string Launch;
        public string Target = "";
        public string Exe = "";
        public string Icon = "";
        public string IconKey = "";
        public string IconMode = "";
        public int IconIndex = 0;
        public string Source = "";
        public int Score = 0;
        public string GroupKey = "";
    }

    static bool IsLaunchableTarget(string target)
    {
        if (string.IsNullOrEmpty(target)) return false;
        if (BadTargetRegex.IsMatch(target)) return false;
        string ext = Path.GetExtension(target).ToLowerInvariant();
        if (ext != ".exe" && ext != ".bat" && ext != ".cmd" && ext != ".com" && ext != ".msc") return false;
        if (!File.Exists(target)) return false;
        // skip built-in Windows system utilities
        string lower = target.ToLowerInvariant();
        string sys32 = Environment.GetFolderPath(Environment.SpecialFolder.System).ToLowerInvariant();
        string syswow = Environment.GetFolderPath(Environment.SpecialFolder.SystemX86).ToLowerInvariant();
        if (lower.StartsWith(sys32 + "\\") || lower.StartsWith(syswow + "\\")) return false;
        string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows).ToLowerInvariant();
        if (lower == winDir + "\\explorer.exe" || lower == winDir + "\\notepad.exe") return false;
        return true;
    }

    static void AssignIconSource(AppEntry a, LinkInfo li)
    {
        if (!string.IsNullOrEmpty(li.IconPath))
        {
            int idx;
            string iconFile = ParseIconLocation(li.IconPath + "," + li.IconIndex, out idx);
            if (File.Exists(iconFile))
            {
                a.IconMode = "res";
                a.IconKey = "res|" + iconFile + "|" + idx;
                a.IconIndex = idx;
                return;
            }
        }
        a.IconMode = "assoc";
        a.IconKey = "assoc|" + a.Target;
    }

    static List<AppEntry> CollectApps()
    {
        List<AppEntry> all = new List<AppEntry>();
        HashSet<string> seenTarget = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        string[] roots = new string[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu), "Programs")
        };

        foreach (string root in roots)
        {
            if (!Directory.Exists(root)) continue;
            string[] files;
            try { files = Directory.GetFiles(root, "*.lnk", SearchOption.AllDirectories); }
            catch { continue; }
            Array.Sort(files, StringComparer.OrdinalIgnoreCase);
            foreach (string lnk in files)
            {
                string rel = lnk.Substring(root.Length).TrimStart('\\');
                if (rel.StartsWith("Startup\\", StringComparison.OrdinalIgnoreCase)) continue;
                string name = Path.GetFileNameWithoutExtension(lnk).Trim();
                if (name.Length == 0 || name.Length > 70) continue;
                if (SkipNameRegex.IsMatch(name)) continue;

                LinkInfo li = ReadShortcut(lnk);
                string target = li.Target;
                if (!IsLaunchableTarget(target)) continue;
                if (BadTargetRegex.IsMatch(Path.GetFileName(target))) continue;

                AppEntry a = new AppEntry();
                a.Id = Md5("app|" + lnk.ToLowerInvariant(), 12);
                a.Name = name;
                a.Launch = lnk;
                a.Target = target;
                a.Exe = Path.GetFileName(target).ToLowerInvariant();
                a.Source = "startmenu";
                a.GroupKey = target.ToLowerInvariant();
                // grouping score: prefer clean names without version numbers and without "(User)"
                int score = 0;
                if (VersionNameRegex.IsMatch(name)) score += 10;
                if (name.IndexOf("(User)", StringComparison.OrdinalIgnoreCase) >= 0) score += 4;
                score += name.Length / 20;
                a.Score = score;
                AssignIconSource(a, li);
                all.Add(a);
            }
        }

        // Registry uninstall entries (apps that have no Start Menu shortcut)
        HashSet<string> seenName = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        HashSet<string> seenExe = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (AppEntry a in all) { seenName.Add(a.Name); seenExe.Add(a.GroupKey); }

        Regex regBad = new Regex(@"(?i)(visual c\+\+ (redistributable|minimum runtime)|\.net (framework|runtime)|update for |hotfix|^kb\d|security update|redistributable|windows (software development kit|driver kit|sdk)|language pack|^microsoft update|update helper|compatibility|^windows subsystem|wsl|edge update|web media extensions|vp9 video|hevc video|raw image|photos (legacy)?\b.*extension|feedback hub|mixed reality|solitaire|office (language|proofing)|desktop runtime|module docs|application verifier|app cert kit)", RegexOptions.Compiled);
        string[] regPaths = new string[] {
            @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
        };
        RegistryKey[] hives = new RegistryKey[] { Registry.LocalMachine, Registry.CurrentUser };
        foreach (RegistryKey hive in hives)
        {
            foreach (string rp in regPaths)
            {
                try
                {
                    using (RegistryKey key = hive.OpenSubKey(rp))
                    {
                        if (key == null) continue;
                        string[] names = key.GetSubKeyNames();
                        Array.Sort(names, StringComparer.OrdinalIgnoreCase);
                        foreach (string sub in names)
                        {
                            try
                            {
                                using (RegistryKey sk = key.OpenSubKey(sub))
                                {
                                    if (sk == null) continue;
                                    string display = sk.GetValue("DisplayName") as string;
                                    if (string.IsNullOrEmpty(display)) continue;
                                    display = display.Trim();
                                    if (display.Length > 70) continue;
                                    if (regBad.IsMatch(display) || SkipNameRegex.IsMatch(display)) continue;
                                    if (sk.GetValue("SystemComponent") != null && Convert.ToInt32(sk.GetValue("SystemComponent")) == 1) continue;
                                    if (sk.GetValue("ParentKeyName") != null) continue;
                                    if (seenName.Contains(display)) continue;

                                    string rawIcon = sk.GetValue("DisplayIcon") as string;
                                    if (string.IsNullOrEmpty(rawIcon)) continue;
                                    int idx;
                                    string exe = ParseIconLocation(rawIcon, out idx);
                                    if (!exe.ToLowerInvariant().EndsWith(".exe")) continue;
                                    if (!IsLaunchableTarget(exe)) continue;
                                    if (BadTargetRegex.IsMatch(Path.GetFileName(exe))) continue;
                                    string gk = exe.ToLowerInvariant();
                                    if (seenExe.Contains(gk)) continue;

                                    AppEntry a = new AppEntry();
                                    a.Id = Md5("reg|" + gk, 12);
                                    a.Name = display;
                                    a.Launch = exe;
                                    a.Target = exe;
                                    a.Exe = Path.GetFileName(exe).ToLowerInvariant();
                                    a.Source = "registry";
                                    a.GroupKey = gk;
                                    a.IconMode = "assoc";
                                    a.IconKey = "assoc|" + exe;
                                    seenExe.Add(gk);
                                    seenName.Add(display);
                                    all.Add(a);
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }
            }
        }

        // Packaged / Store apps from the Start apps list (ChatGPT, Claude, Calculator, Paint, Notepad ...)
        Regex uwpNameBad = new Regex(@"(?i)^(uninstall .*|voice access|live captions|magnifier|narrator|on-screen keyboard|getting started|windows update|security|wireless|debuggable package manager|open source play store|.*command prompt.*|developer .*|install additional tools.*|game bar|dev home|windows backup|quick assist|get help|feedback hub|tips|cortana|mixed reality portal|phone link|solitaire & casual games|microsoft news|onedrive photos|windows security|click to do|audio controls|intel.*graphics.*)$", RegexOptions.Compiled);
        Regex uwpIdBad = new Regex(@"(?i)(BingNews|BingWeather|XboxGamingOverlay|MicrosoftSolitaireCollection|OneDrive\.Photos|QuickAssist|GetHelp|FeedbackHub|YourPhone|SecHealthUI|DevHome|Windows\.Client\.CBS|Windows\.Client\.CoreAI)", RegexOptions.Compiled);
        foreach (StartApp sa in GetStartApps())
        {
            try
            {
                if (sa.AppId.IndexOf('!') < 0) continue; // skip Win32 shortcuts, we already have them
                if (sa.AppId.StartsWith("Microsoft.AutoGenerated.", StringComparison.OrdinalIgnoreCase)) continue;
                if (uwpIdBad.IsMatch(sa.AppId)) continue;
                string nm = sa.Name;
                if (nm.Length == 0 || nm.Length > 70) continue;
                if (uwpNameBad.IsMatch(nm) || SkipNameRegex.IsMatch(nm)) continue;
                if (seenName.Contains(nm)) continue;
                string gk = "uwp:" + sa.AppId.ToLowerInvariant();
                if (seenExe.Contains(gk)) continue;
                AppEntry a = new AppEntry();
                a.Id = Md5("uwp|" + gk, 12);
                a.Name = nm;
                a.Launch = "shell:AppsFolder\\" + sa.AppId;
                a.Target = "";
                a.Exe = "";
                a.Source = "uwp";
                a.GroupKey = gk;
                a.IconMode = "uwp";
                a.IconKey = "uwp|" + sa.AppId;
                a.Score = 0;
                seenExe.Add(gk);
                seenName.Add(nm);
                all.Add(a);
            }
            catch { }
        }

        // Group duplicates by target exe: keep the cleanest name
        Dictionary<string, AppEntry> best = new Dictionary<string, AppEntry>(StringComparer.OrdinalIgnoreCase);
        Dictionary<string, AppEntry> bestByName = new Dictionary<string, AppEntry>(StringComparer.OrdinalIgnoreCase);
        foreach (AppEntry a in all)
        {
            if (a.Source != "uwp" && a.Source != "registry")
            {
                string nk = (a.Exe ?? "") + "|" + a.Name.ToLowerInvariant();
                if (bestByName.ContainsKey(nk) && a.Source == "startmenu") continue;
                bestByName[nk] = a;
            }
            AppEntry cur;
            if (!best.TryGetValue(a.GroupKey, out cur) || a.Score < cur.Score) best[a.GroupKey] = a;
        }

        List<AppEntry> apps = new List<AppEntry>(best.Values);
        apps.Sort(delegate(AppEntry x, AppEntry y) { return string.Compare(x.Name, y.Name, StringComparison.CurrentCultureIgnoreCase); });

        // Extract icons in parallel (cache-aware)
        Dictionary<string, string> iconMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        object mapLock = new object();
        List<AppEntry> needIcons = new List<AppEntry>();
        foreach (AppEntry a in apps) { if (!needIcons.Contains(a)) needIcons.Add(a); }
        Parallel.ForEach(needIcons, new ParallelOptions { MaxDegreeOfParallelism = 8 }, delegate(AppEntry a)
        {
            string icon = "";
            try
            {
                if (a.IconMode == "uwp")
                {
                    icon = IconFromAppsFolder(a.IconKey.Substring(4));
                }
                else if (a.IconMode == "res")
                {
                    string iconFile = ParseIconLocation(a.IconKey.Split('|')[1] + "," + a.IconIndex, out a.IconIndex);
                    icon = IconFromResource(iconFile, a.IconIndex, a.IconKey);
                    if (icon == "" && a.Target != "") icon = IconAssociated(a.Target, "assoc|" + a.Target);
                }
                else icon = IconAssociated(a.Target, a.IconKey);
            }
            catch { }
            lock (mapLock) { a.Icon = icon; }
        });

        return apps;
    }

    static string AppToJson(AppEntry a)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("{");
        sb.Append("\"id\":").Append(J(a.Id)).Append(",");
        sb.Append("\"name\":").Append(J(a.Name)).Append(",");
        sb.Append("\"launch\":").Append(J(a.Launch)).Append(",");
        sb.Append("\"exe\":").Append(J(a.Exe)).Append(",");
        sb.Append("\"icon\":").Append(J(a.Icon)).Append(",");
        sb.Append("\"source\":").Append(J(a.Source));
        sb.Append("}");
        return sb.ToString();
    }

    // ---------------- list-windows ----------------
    static readonly HashSet<string> SkipWindowExe = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "explorer.exe", "searchhost.exe", "startmenuexperiencehost.exe", "shellexperiencehost.exe",
        "textinputhost.exe", "lockapp.exe",
        "searchapp.exe", "sihost.exe", "ctfmon.exe", "nvidia geforce overlay.exe",
        "gamebar.exe", "gamebarftserver.exe", "widgets.exe", "widgetservice.exe", "openconsole.exe",
        "consent.exe", "dwm.exe", "fontdrvhost.exe"
    };

    static List<string> ListWindows()
    {
        List<string> items = new List<string>();
        HashSet<string> seen = new HashSet<string>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            try
            {
                if (!IsWindowVisible(hWnd)) return true;
                if (GetWindowTextLength(hWnd) == 0) return true;
                if (GetWindow(hWnd, 4) != IntPtr.Zero) return true; // owned window
                int cloaked = 0;
                try { DwmGetWindowAttribute(hWnd, 14, out cloaked, sizeof(int)); } catch { }
                if (cloaked != 0) return true;
                RECT r;
                if (!GetWindowRect(hWnd, out r)) return true;
                int w = r.Right - r.Left, h = r.Bottom - r.Top;
                if (w < 140 || h < 100) return true;

                StringBuilder sb = new StringBuilder(512);
                GetWindowText(hWnd, sb, sb.Capacity);
                string title = Regex.Replace(sb.ToString(), @"\s+", " ").Trim();
                if (title.Length == 0) return true;
                if (title.Length > 90) title = title.Substring(0, 88) + "…";
                if (title.IndexOf("JARVIS OS", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                if (title == "Program Manager" || title == "Microsoft Text Input Application") return true;

                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                string exePath = "", exeName = "";
                try
                {
                    Process p = Process.GetProcessById((int)pid);
                    exePath = p.MainModule.FileName;
                    exeName = Path.GetFileName(exePath);
                }
                catch { }
                if (exePath == "") return true;
                if (SkipWindowExe.Contains(exeName)) return true;
                if (seen.Contains(title.ToLowerInvariant() + "|" + exeName.ToLowerInvariant())) return true;
                seen.Add(title.ToLowerInvariant() + "|" + exeName.ToLowerInvariant());

                string icon = "";
                if (ExtractIconsDir != "")
                {
                    // prefer the window's own icon (works for UWP / packaged apps too), fall back to the exe icon
                    try
                    {
                        IntPtr iconResult;
                        IntPtr ok = SendMessageTimeout(hWnd, 0x007F, new IntPtr(1), IntPtr.Zero, 2, 120, out iconResult);
                        if (ok != IntPtr.Zero && iconResult != IntPtr.Zero)
                        {
                            IntPtr copy = CopyIcon(iconResult);
                            if (copy != IntPtr.Zero) icon = SaveIconFromHandle(copy, "wndicon|" + exePath + "|" + title);
                        }
                    }
                    catch { }
                    if (icon == "") icon = IconAssociated(exePath, "assoc|" + exePath);
                }

                string exeShort = Path.GetFileNameWithoutExtension(exePath).ToLowerInvariant();
                if (exeName.Equals("ApplicationFrameHost.exe", StringComparison.OrdinalIgnoreCase)) exeShort = "";

                StringBuilder j = new StringBuilder();
                j.Append("{");
                j.Append("\"hwnd\":").Append((hWnd.ToInt64()).ToString()).Append(",");
                j.Append("\"title\":").Append(J(title)).Append(",");
                j.Append("\"exe\":").Append(J(exeShort)).Append(",");
                j.Append("\"icon\":").Append(J(icon)).Append(",");
                j.Append("\"minimized\":").Append(IsIconic(hWnd) ? "true" : "false");
                j.Append("}");
                items.Add(j.ToString());
            }
            catch { }
            return true;
        }, IntPtr.Zero);
        return items;
    }

    // ---------------- window actions ----------------
    static void LowerWindow(long hwndRaw)
    {
        // put the app window behind our fullscreen launcher without minimizing it,
        // so the launcher stays visible and the DWM live thumbnail keeps updating
        SetWindowPos(new IntPtr(hwndRaw), new IntPtr(1), 0, 0, 0, 0, 0x0013); // HWND_BOTTOM, NOSIZE|NOMOVE|NOACTIVATE
    }

    static bool FocusPid(int pid)
    {
        IntPtr best = IntPtr.Zero;
        int bestArea = 0;
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            try
            {
                if (!IsWindowVisible(h)) return true;
                uint wp;
                GetWindowThreadProcessId(h, out wp);
                if ((int)wp != pid) return true;
                RECT r;
                if (!GetWindowRect(h, out r)) return true;
                int w = r.Right - r.Left, hh = r.Bottom - r.Top;
                if (w < 100 || hh < 80) return true;
                int area = w * hh;
                if (area > bestArea) { bestArea = area; best = h; }
            }
            catch { }
            return true;
        }, IntPtr.Zero);
        if (best == IntPtr.Zero) return false;
        ForceForeground(best);
        return true;
    }

    // long-running host: registers DWM live thumbnails of running apps into the Electron window
    static IntPtr FindHostWindow(int pid)
    {
        IntPtr best = IntPtr.Zero;
        int bestArea = 0;
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            try
            {
                if (!IsWindowVisible(h)) return true;
                uint wp;
                GetWindowThreadProcessId(h, out wp);
                if ((int)wp != pid) return true;
                RECT r;
                if (!GetWindowRect(h, out r)) return true;
                int area = (r.Right - r.Left) * (r.Bottom - r.Top);
                if (area > bestArea) { bestArea = area; best = h; }
            }
            catch { }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    class ThumbSlot { public IntPtr Thumb = IntPtr.Zero; public IntPtr Src = IntPtr.Zero; }

    static int ThumbHost(string pidArg)
    {
        int pid;
        if (!int.TryParse(pidArg, out pid)) { Console.WriteLine("ERR bad-pid"); return 1; }
        Dictionary<int, ThumbSlot> slots = new Dictionary<int, ThumbSlot>();
        IntPtr host = FindHostWindow(pid);
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;
            if (line == "QUIT") break;
            if (host == IntPtr.Zero) host = FindHostWindow(pid);
            if (line == "CLEAR")
            {
                foreach (KeyValuePair<int, ThumbSlot> kv in slots) { if (kv.Value.Thumb != IntPtr.Zero) DwmUnregisterThumbnail(kv.Value.Thumb); }
                slots.Clear();
                Console.WriteLine("CLEAR OK");
                Console.Out.Flush();
                continue;
            }
            string[] parts = line.Split(' ');
            if (parts.Length == 0) continue;
            if (parts[0] == "CLS" && parts.Length >= 2)
            {
                int slot;
                if (!int.TryParse(parts[1], out slot)) continue;
                ThumbSlot old;
                if (slots.TryGetValue(slot, out old))
                {
                    if (old.Thumb != IntPtr.Zero) DwmUnregisterThumbnail(old.Thumb);
                    slots.Remove(slot);
                }
                Console.WriteLine("CLS " + slot + " OK");
                Console.Out.Flush();
                continue;
            }
            if (parts[0] == "SET" && parts.Length >= 8)
            {
                int slot, x, y, w, h, opacity;
                long srcRaw;
                if (!int.TryParse(parts[1], out slot) || !long.TryParse(parts[2], out srcRaw) ||
                    !int.TryParse(parts[3], out x) || !int.TryParse(parts[4], out y) ||
                    !int.TryParse(parts[5], out w) || !int.TryParse(parts[6], out h) || !int.TryParse(parts[7], out opacity)) continue;
                if (host == IntPtr.Zero) { Console.WriteLine("ERR " + slot + " no-host"); Console.Out.Flush(); continue; }
                IntPtr src = new IntPtr(srcRaw);
                if (!IsWindow(src)) { Console.WriteLine("ERR " + slot + " bad-src"); Console.Out.Flush(); continue; }
                if (w < 8) w = 8;
                if (h < 8) h = 8;
                if (opacity < 0) opacity = 0;
                if (opacity > 255) opacity = 255;
                ThumbSlot ts;
                if (!slots.TryGetValue(slot, out ts)) { ts = new ThumbSlot(); slots[slot] = ts; }
                if (ts.Thumb != IntPtr.Zero && ts.Src != src) { DwmUnregisterThumbnail(ts.Thumb); ts.Thumb = IntPtr.Zero; }
                if (ts.Thumb == IntPtr.Zero)
                {
                    int reg = DwmRegisterThumbnail(host, src, out ts.Thumb);
                    ts.Src = src;
                    if (reg != 0)
                    {
                        ts.Thumb = IntPtr.Zero;
                        uint hPid2, sPid2;
                        GetWindowThreadProcessId(host, out hPid2);
                        GetWindowThreadProcessId(src, out sPid2);
                        Console.WriteLine("ERR " + slot + " reg-" + reg + " host=" + host.ToInt64() + "(pid " + hPid2 + " vis " + (IsWindowVisible(host) ? 1 : 0) + ") src=" + src.ToInt64() + "(pid " + sPid2 + " vis " + (IsWindowVisible(src) ? 1 : 0) + ")");
                        Console.Out.Flush();
                        continue;
                    }
                }
                // letterbox inside the requested box to keep the app's aspect ratio
                int dx = x, dy = y, dw = w, dh = h;
                SIZE ssz;
                if (DwmQueryThumbnailSourceSize(ts.Thumb, out ssz) == 0 && ssz.cx > 0 && ssz.cy > 0)
                {
                    double scale = Math.Min((double)w / ssz.cx, (double)h / ssz.cy);
                    int nw = Math.Max(1, (int)Math.Round(ssz.cx * scale));
                    int nh = Math.Max(1, (int)Math.Round(ssz.cy * scale));
                    dx = x + (w - nw) / 2;
                    dy = y + (h - nh) / 2;
                    dw = nw;
                    dh = nh;
                }
                DWM_THUMBNAIL_PROPERTIES props = new DWM_THUMBNAIL_PROPERTIES();
                props.dwFlags = 0x1 | 0x4 | 0x8; // RECTDESTINATION | OPACITY | VISIBLE
                props.rcDestination = new RECT { Left = dx, Top = dy, Right = dx + dw, Bottom = dy + dh };
                props.opacity = (byte)opacity;
                props.fVisible = true;
                int hr = DwmUpdateThumbnailProperties(ts.Thumb, ref props);
                Console.WriteLine((hr == 0 ? "OK " : "ERR ") + slot + " " + hr.ToString() + " " + dx + "," + dy + "," + dw + "," + dh);
                Console.Out.Flush();
            }
        }
        foreach (KeyValuePair<int, ThumbSlot> kv in slots) { if (kv.Value.Thumb != IntPtr.Zero) DwmUnregisterThumbnail(kv.Value.Thumb); }
        return 0;
    }

    static void ForceForeground(IntPtr hWnd)
    {
        if (IsIconic(hWnd)) ShowWindow(hWnd, 9); // SW_RESTORE
        else ShowWindow(hWnd, 5); // SW_SHOW
        try
        {
            uint fgPid;
            uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
            uint curThread = GetCurrentThreadId();
            bool att = false;
            if (fgThread != 0 && fgThread != curThread) att = AttachThreadInput(curThread, fgThread, true);
            keybd_event(0x12, 0, 0, UIntPtr.Zero);
            keybd_event(0x12, 0, 2, UIntPtr.Zero);
            BringWindowToTop(hWnd);
            SetForegroundWindow(hWnd);
            if (att) AttachThreadInput(curThread, fgThread, false);
        }
        catch { }
    }

    // ---------------- main ----------------
    [STAThread]
    static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        if (args.Length == 0) { Console.WriteLine("{\"error\":\"no command\"}"); return 1; }
        string cmd = args[0].ToLowerInvariant();
        try
        {
            if (cmd == "list-apps")
            {
                ExtractIconsDir = args.Length > 1 ? args[1] : Path.Combine(Path.GetTempPath(), "jarvisos-icons");
                Directory.CreateDirectory(ExtractIconsDir);
                List<AppEntry> apps = CollectApps();
                StringBuilder sb = new StringBuilder("[");
                for (int i = 0; i < apps.Count; i++)
                {
                    if (i > 0) sb.Append(",");
                    sb.Append(AppToJson(apps[i]));
                }
                sb.Append("]");
                Console.WriteLine(sb.ToString());
                return 0;
            }
            if (cmd == "list-windows")
            {
                ExtractIconsDir = args.Length > 1 ? args[1] : "";
                if (ExtractIconsDir != "") Directory.CreateDirectory(ExtractIconsDir);
                List<string> items = ListWindows();
                Console.WriteLine("[" + string.Join(",", items.ToArray()) + "]");
                return 0;
            }
            if (cmd == "launch")
            {
                if (args.Length < 2) { Console.WriteLine("{\"ok\":false,\"error\":\"missing file\"}"); return 1; }
                string file = args[1];
                if (file.StartsWith("shell:", StringComparison.OrdinalIgnoreCase))
                {
                    ProcessStartInfo eps = new ProcessStartInfo("explorer.exe", "\"" + file + "\"");
                    eps.UseShellExecute = false;
                    Process.Start(eps);
                    Console.WriteLine("{\"ok\":true}");
                    return 0;
                }
                ProcessStartInfo psi = new ProcessStartInfo(file);
                psi.UseShellExecute = true;
                if (args.Length > 2 && args[2] != "") psi.Arguments = args[2];
                if (args.Length > 3 && args[3] != "") psi.WorkingDirectory = args[3];
                Process.Start(psi);
                Console.WriteLine("{\"ok\":true}");
                return 0;
            }
            if (cmd == "lower")
            {
                if (args.Length < 2) { Console.WriteLine("{\"ok\":false,\"error\":\"missing hwnd\"}"); return 1; }
                LowerWindow(long.Parse(args[1]));
                Console.WriteLine("{\"ok\":true}");
                return 0;
            }
            if (cmd == "focus-pid")
            {
                if (args.Length < 2) { Console.WriteLine("{\"ok\":false,\"error\":\"missing pid\"}"); return 1; }
                bool ok = FocusPid(int.Parse(args[1]));
                Console.WriteLine(ok ? "{\"ok\":true}" : "{\"ok\":false}");
                return 0;
            }
            if (cmd == "pid-info")
            {
                int pid = int.Parse(args[1]);
                EnumWindows(delegate(IntPtr h, IntPtr l)
                {
                    uint wp;
                    GetWindowThreadProcessId(h, out wp);
                    if ((int)wp != pid) return true;
                    RECT r;
                    GetWindowRect(h, out r);
                    StringBuilder tb = new StringBuilder(200);
                    GetWindowText(h, tb, 200);
                    Console.WriteLine("hwnd=" + h.ToInt64() + " vis=" + (IsWindowVisible(h) ? 1 : 0) + " owner=" + GetWindow(h, 4).ToInt64() + " area=" + ((r.Right - r.Left) * (r.Bottom - r.Top)) + " title=" + tb.ToString());
                    return true;
                }, IntPtr.Zero);
                return 0;
            }
            if (cmd == "thumbhost")
            {
                return ThumbHost(args.Length > 1 ? args[1] : "");
            }
            if (cmd == "window")
            {
                if (args.Length < 3) { Console.WriteLine("{\"ok\":false,\"error\":\"missing args\"}"); return 1; }
                string action = args[1].ToLowerInvariant();
                long raw = long.Parse(args[2]);
                IntPtr hWnd = new IntPtr(raw);
                if (action == "focus") ForceForeground(hWnd);
                else if (action == "minimize") ShowWindow(hWnd, 6);
                else if (action == "maximize") { ShowWindow(hWnd, 3); ForceForeground(hWnd); }
                else if (action == "close") PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
                else { Console.WriteLine("{\"ok\":false,\"error\":\"unknown action\"}"); return 1; }
                Console.WriteLine("{\"ok\":true}");
                return 0;
            }
            Console.WriteLine("{\"error\":\"unknown command\"}");
            return 1;
        }
        catch (Exception ex)
        {
            Console.WriteLine("{\"error\":" + J(ex.Message) + "}");
            return 1;
        }
    }
}
