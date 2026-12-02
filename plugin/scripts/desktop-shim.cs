// Built as a Windows GUI executable: no console allocation, but inherited pipes
// remain usable. Configuration is adjacent private JSON, never embedded paths.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class DesktopShim {
    private static string PathValue(Dictionary<string, object> config, string key, bool directory) {
        object raw;
        if (!config.TryGetValue(key, out raw) || !(raw is string)) throw new IOException("Invalid path configuration");
        string path = (string)raw;
        if (!Path.IsPathRooted(path) || !String.Equals(Path.GetFullPath(path), path, StringComparison.OrdinalIgnoreCase) ||
            (directory ? !Directory.Exists(path) : !File.Exists(path))) throw new IOException("Missing configured path");
        return path;
    }

    // Windows CommandLineToArgvW / CRT rules, including empty args, embedded
    // quotes, and runs of backslashes before quotes or the closing delimiter.
    private static string Quote(string value) {
        StringBuilder result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
            result.Append(c); slashes = 0;
        }
        result.Append('\\', slashes * 2); result.Append('"');
        return result.ToString();
    }

    private static bool TakesValue(string arg) {
        return arg == "-c" || arg == "--config" || arg == "-C" || arg == "--cd" ||
            arg == "-p" || arg == "--profile" || arg == "--enable" || arg == "--disable" || arg == "--listen";
    }

    private static bool IsServer(string[] args) {
        int command = -1;
        for (int i = 0; i < args.Length; i++) {
            string arg = args[i];
            if (arg == "--help" || arg == "-h" || arg == "--version" || arg == "-V") return false;
            if (TakesValue(arg)) { i++; continue; }
            if (arg.StartsWith("-", StringComparison.Ordinal)) continue;
            command = i; break;
        }
        if (command < 0 || args[command] != "app-server") return false;
        for (int i = command + 1; i < args.Length; i++) {
            string arg = args[i];
            // The shared proxy owns a stdio connection. Leave network listeners
            // (and malformed listener arguments) to the native executable.
            if (arg == "--listen") {
                if (++i >= args.Length || args[i] != "stdio://") return false;
                continue;
            }
            if (arg.StartsWith("--listen=", StringComparison.Ordinal)) {
                if (arg != "--listen=stdio://") return false;
                continue;
            }
            if (TakesValue(arg)) { i++; continue; }
            // A one-shot startup policy read emits a single JSON document and
            // uses closed stdin. It must bypass the live JSON-RPC proxy.
            if (arg == "--print-startup-config") return false;
            if (arg == "--help" || arg == "-h" || arg == "--version" || arg == "-V" || arg == "help" ||
                arg.StartsWith("generate-", StringComparison.Ordinal) || arg == "daemon" || arg == "proxy") return false;
        }
        return true;
    }

    private static int Main(string[] args) {
        try {
            string ownPath = Assembly.GetExecutingAssembly().Location;
            string configPath = Path.Combine(Path.GetDirectoryName(ownPath), "desktop-shim.private.json");
            if (new FileInfo(configPath).Length > 65536) throw new IOException("Oversized configuration");
            var config = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(configPath));
            object version;
            if (!config.TryGetValue("version", out version) || !Object.Equals(version, 1)) throw new IOException("Unsupported configuration");
            string native = PathValue(config, "nativeCodexPath", false);
            if (String.Equals(native, ownPath, StringComparison.OrdinalIgnoreCase)) throw new IOException("Recursive native path");
            string executable = native;
            var forwarded = new List<string>();
            bool server = IsServer(args);
            if (server) {
                executable = PathValue(config, "nodePath", false);
                forwarded.Add(PathValue(config, "proxyPath", false));
                forwarded.Add("--native"); forwarded.Add(native);
                forwarded.Add("--state-dir"); forwarded.Add(PathValue(config, "stateDir", true));
                forwarded.Add("--");
            }
            forwarded.AddRange(args);
            var quoted = new List<string>();
            foreach (string arg in forwarded) quoted.Add(Quote(arg));
            var start = new ProcessStartInfo(executable, String.Join(" ", quoted.ToArray()));
            start.UseShellExecute = false; start.CreateNoWindow = true;
            if (server) {
                start.EnvironmentVariables.Remove("CODEX_WECHAT_DESKTOP_EXECUTABLE");
                if (config.ContainsKey("desktopPath")) {
                    string desktop = PathValue(config, "desktopPath", false);
                    if (!String.Equals(Path.GetExtension(desktop), ".exe", StringComparison.OrdinalIgnoreCase)) throw new IOException("Invalid desktop executable");
                    start.EnvironmentVariables["CODEX_WECHAT_DESKTOP_EXECUTABLE"] = desktop;
                }
            }
            start.RedirectStandardInput = true; start.RedirectStandardOutput = true; start.RedirectStandardError = true;
            using (var child = Process.Start(start)) {
                // Input may remain open when child exits. A background thread
                // must not keep the shim alive waiting for the parent's EOF.
                var input = new Thread(delegate() {
                    try {
                        Stream source = Console.OpenStandardInput();
                        Stream destination = child.StandardInput.BaseStream;
                        byte[] buffer = new byte[81920];
                        int count;
                        while ((count = source.Read(buffer, 0, buffer.Length)) > 0) {
                            destination.Write(buffer, 0, count);
                            // Process stdin is a buffered FileStream. Small live
                            // protocol frames must reach the child before EOF.
                            destination.Flush();
                        }
                    }
                    catch (IOException) { } catch (ObjectDisposedException) { }
                    finally { try { child.StandardInput.Close(); } catch (InvalidOperationException) { } }
                });
                input.IsBackground = true; input.Start();
                Task output = child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
                Task error = child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
                child.WaitForExit(); Task.WaitAll(output, error);
                return child.ExitCode;
            }
        } catch (Exception) {
            // Never emit configuration paths, secrets, or diagnostics on stdout.
            Console.Error.WriteLine("Codex desktop shim could not start or forward the configured process.");
            return 1;
        }
    }
}
