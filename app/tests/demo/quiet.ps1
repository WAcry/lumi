# Run a command on a separate Windows desktop so its windows never reach the
# user's screen. Each run has its own desktop, so runs never fight over the
# keyboard focus. Output goes to a file. Usage: quiet.ps1 -Log out.txt -Cwd dir -Command 'node x.js'
param([string]$Log, [string]$Cwd, [string]$Command, [switch]$Detach)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Quiet {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct SI { public int cb; public string r; public string desktop; public string title;
    public int x,y,xs,ys,xc,yc,fill,flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr p,t; public int pid,tid; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateDesktopW(string n, IntPtr d, IntPtr m, int f, uint a, IntPtr s);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint c);
  public static int Run(string cmd, string cwd, string name, bool detach) {
    IntPtr d = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (d == IntPtr.Zero) throw new Exception("desktop " + Marshal.GetLastWin32Error());
    SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.desktop = name; PI pi;
    if (!CreateProcessW(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, cwd, ref si, out pi)) throw new Exception("process " + Marshal.GetLastWin32Error());
    if (detach) { Console.WriteLine(pi.pid); WaitForSingleObject(pi.p, 1500); return 0; }
    WaitForSingleObject(pi.p, 0xffffffff); uint c; GetExitCodeProcess(pi.p, out c); return (int)c;
  }
}
'@
$code = [Quiet]::Run("cmd.exe /d /s /c `"$Command > `"$Log`" 2>&1`"", $Cwd, "lumi-$PID", [bool]$Detach)
exit $code
