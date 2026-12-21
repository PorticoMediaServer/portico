using System;
using System.IO;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;
using Windows.ApplicationModel;
using Windows.Data.Json;
using Windows.Graphics.Display.Core;
using Windows.Security.ExchangeActiveSyncProvisioning;
using Windows.Storage;
using Windows.Storage.Streams;
using Windows.System;
using Windows.System.Profile;
using Windows.UI.Core;
using Windows.UI.Xaml;
using Windows.UI.Xaml.Controls;

namespace PorticoXbox
{
    /// <summary>
    /// The Xbox host's one page: a WebView2 that serves the staged web payload (the "web" folder in
    /// the package) at <see cref="Origin"/>, and the bridge the page's adapter expects
    /// (apps/xbox/src/host.ts): the console's facts before the page loads, the page's request to
    /// close, and memory warnings.
    /// </summary>
    public sealed partial class MainPage : Page
    {
        /// <summary>
        /// The page's origin. Portico servers allow exactly this origin to read their answers
        /// (server/internal/api/cors.go). Plain http, because most servers on a home network are
        /// plain http and a page at an https address may not call them; a .localhost name is still
        /// a secure context, and no website can have it.
        /// </summary>
        private const string Origin = "http://xbox.portico.localhost";

        public MainPage()
        {
            InitializeComponent();
            // B belongs to the page: it walks the app's Back ladder and asks to close only from
            // Home's rail. Left unhandled, the system would send every B back to the console's Home.
            SystemNavigationManager.GetForCurrentView().BackRequested += (sender, args) => args.Handled = true;
            Loaded += async (sender, args) => await StartAsync();
        }

        private async Task StartAsync()
        {
            await View.EnsureCoreWebView2Async();
            CoreWebView2 core = View.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
#if !DEBUG
            core.Settings.AreDevToolsEnabled = false;
#endif
            core.AddWebResourceRequestedFilter(Origin + "/*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += ServePackagedFile;
            core.WebMessageReceived += OnPageMessage;
            // The app never leaves its own page: links elsewhere and new windows go nowhere, and a
            // frame inside the page may hold only the app's own files or content the page wrote
            // itself (about:blank, about:srcdoc). A feature that needs a frame from elsewhere
            // must widen this on purpose.
            core.NavigationStarting += (sender, args) => args.Cancel = !IsOwnPage(args.Uri);
            core.FrameNavigationStarting += (sender, args) => args.Cancel = !(IsOwnPage(args.Uri) || args.Uri == "about:blank" || args.Uri == "about:srcdoc");
            core.NewWindowRequested += (sender, args) => args.Handled = true;
            // Chromium's Local Network Access asks before a page with no address of its own (this one
            // is served from the package) calls a server on the home network or on this device. That
            // is what the app is for, and the package's privateNetworkClientServer capability is the
            // owner's consent, so the host says yes for its own page only.
            core.PermissionRequested += (sender, args) =>
            {
                if (IsOwnPage(args.Uri) && IsNetworkAccess(args.PermissionKind))
                {
                    args.State = CoreWebView2PermissionState.Allow;
                }
            };
            await core.AddScriptToExecuteOnDocumentCreatedAsync("window.porticoXboxHost = Object.freeze(" + ConsoleFacts().Stringify() + ");");
            MemoryManager.AppMemoryUsageIncreased += OnMemoryUsageIncreased;
            core.Navigate(Origin + "/index.html");
            View.Focus(FocusState.Programmatic);
        }

        /// <summary>The app's own page: the origin itself, or any path under it.</summary>
        private static bool IsOwnPage(string uri)
        {
            return uri == Origin || uri.StartsWith(Origin + "/", StringComparison.Ordinal);
        }

        /// <summary>
        /// Chromium's two Local Network Access permissions: CoreWebView2PermissionKind.LocalNetwork
        /// (14) and LoopbackNetwork (15), the second for a server on this device. WebView2 SDKs from
        /// before these kinds were named pass them on as bare numbers, so they are matched by value
        /// as well as by name.
        /// </summary>
        private static bool IsNetworkAccess(CoreWebView2PermissionKind kind)
        {
            int value = (int)kind;
            string name = kind.ToString();
            return value == 14 || value == 15 || name == "LocalNetwork" || name == "LoopbackNetwork";
        }

        /// <summary>
        /// Answers a request for the page's origin from the package's web folder. This handler is
        /// async void, so an exception leaving it would end the app: every failure becomes an
        /// error response instead, and the deferral is always completed.
        /// </summary>
        private async void ServePackagedFile(CoreWebView2 sender, CoreWebView2WebResourceRequestedEventArgs args)
        {
            var deferral = args.GetDeferral();
            try
            {
                args.Response = await PackagedFile(sender.Environment, args.Request.Uri);
            }
            catch (Exception error)
            {
                try
                {
                    args.Response = ErrorResponse(sender.Environment, error);
                }
                catch (Exception)
                {
                    // The view is closing; without a response the request simply fails.
                }
            }
            finally
            {
                deferral.Complete();
            }
        }

        private static async Task<CoreWebView2WebResourceResponse> PackagedFile(CoreWebView2Environment environment, string uri)
        {
            string path = Uri.UnescapeDataString(new Uri(uri).AbsolutePath).TrimStart('/');
            if (path.Length == 0)
            {
                path = "index.html";
            }
            if (path.Contains("..") || path.Contains("\\") || path.Contains(":"))
            {
                return environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
            }
            StorageFolder web = await Package.Current.InstalledLocation.GetFolderAsync("web");
            StorageFile file = await web.GetFileAsync(path.Replace('/', '\\'));
            IRandomAccessStream content = await file.OpenReadAsync();
            return environment.CreateWebResourceResponse(content, 200, "OK", "Content-Type: " + ContentType(file.FileType) + "\r\nCache-Control: no-cache");
        }

        /// <summary>
        /// The answer when the web folder cannot serve a path: missing (404), not a valid file name
        /// or a folder (400), refused by the system (403), or any other failure, such as a read
        /// error (500).
        /// </summary>
        private static CoreWebView2WebResourceResponse ErrorResponse(CoreWebView2Environment environment, Exception error)
        {
            if (error is FileNotFoundException || error is DirectoryNotFoundException)
            {
                return environment.CreateWebResourceResponse(null, 404, "Not Found", "");
            }
            if (error is ArgumentException || error is UriFormatException)
            {
                return environment.CreateWebResourceResponse(null, 400, "Bad Request", "");
            }
            if (error is UnauthorizedAccessException)
            {
                return environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
            }
            return environment.CreateWebResourceResponse(null, 500, "Internal Server Error", "");
        }

        private static string ContentType(string extension)
        {
            switch (extension.ToLowerInvariant())
            {
                case ".html": return "text/html; charset=utf-8";
                case ".js": return "text/javascript; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".json": return "application/json";
                case ".webmanifest": return "application/manifest+json";
                case ".png": return "image/png";
                case ".svg": return "image/svg+xml";
                case ".ttf": return "font/ttf";
                default: return "application/octet-stream";
            }
        }

        /// <summary>The page's requests. Only the app's own page may close the app.</summary>
        private void OnPageMessage(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            if (!IsOwnPage(args.Source))
            {
                return;
            }
            // Read without GetNamedString, which throws when "type" is there but is not a string.
            if (JsonObject.TryParse(args.WebMessageAsJson, out JsonObject message)
                && message.TryGetValue("type", out IJsonValue type)
                && type.ValueType == JsonValueType.String
                && type.GetString() == "portico.exit")
            {
                Application.Current.Exit();
            }
        }

        private void OnMemoryUsageIncreased(object sender, object args)
        {
            if (MemoryManager.AppMemoryUsageLevel < AppMemoryUsageLevel.High)
            {
                return;
            }
            _ = Dispatcher.RunAsync(CoreDispatcherPriority.Normal, () => View.CoreWebView2?.PostWebMessageAsJson("{\"type\":\"portico.memory-warning\"}"));
        }

        /// <summary>
        /// What the console says about itself, for the page (apps/xbox/src/host.ts, XboxHostFacts).
        /// HDR is not reported: whether this engine switches the television into HDR for an HDR
        /// stream is unverified, and a wrong claim would send HDR video that shows washed out. The
        /// engine's own answer stands until that is checked on a console.
        /// </summary>
        private static JsonObject ConsoleFacts()
        {
            var facts = new JsonObject();
            var device = new EasClientDeviceInformation();
            if (!string.IsNullOrWhiteSpace(device.SystemProductName))
            {
                facts["model"] = JsonValue.CreateStringValue(device.SystemProductName);
            }
            if (!string.IsNullOrWhiteSpace(device.FriendlyName))
            {
                facts["deviceName"] = JsonValue.CreateStringValue(device.FriendlyName);
            }
            if (ulong.TryParse(AnalyticsInfo.VersionInfo.DeviceFamilyVersion, out ulong version))
            {
                facts["osVersion"] = JsonValue.CreateStringValue($"{(version >> 48) & 0xFFFF}.{(version >> 32) & 0xFFFF}.{(version >> 16) & 0xFFFF}.{version & 0xFFFF}");
            }
            facts["memoryBytes"] = JsonValue.CreateNumberValue(MemoryManager.AppMemoryUsageLimit);
            // Only on a console (or a computer with an HDMI-aware display stack): the output mode.
            HdmiDisplayMode mode = HdmiDisplayInformation.GetForCurrentView()?.GetCurrentDisplayMode();
            if (mode != null)
            {
                var display = new JsonObject
                {
                    ["width"] = JsonValue.CreateNumberValue(mode.ResolutionWidthInRawPixels),
                    ["height"] = JsonValue.CreateNumberValue(mode.ResolutionHeightInRawPixels),
                };
                facts["display"] = display;
            }
            return facts;
        }
    }
}
