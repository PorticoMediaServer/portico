using Windows.ApplicationModel.Activation;
using Windows.UI.ViewManagement;
using Windows.UI.Xaml;
using Windows.UI.Xaml.Controls;

namespace PorticoXbox
{
    /// <summary>
    /// The Xbox host's application: one window, one page, drawn edge to edge.
    /// </summary>
    sealed partial class App : Application
    {
        public App()
        {
            InitializeComponent();
            // The controller drives the page through the Gamepad API; the console's pointer stays hidden.
            RequiresPointerMode = ApplicationRequiresPointerMode.WhenRequested;
        }

        protected override void OnLaunched(LaunchActivatedEventArgs args)
        {
            // Edge to edge, so a film fills the television. The shared TV screens keep their own
            // content inside the TV-safe margins, as they do on Android TV and Fire TV.
            ApplicationView.GetForCurrentView().SetDesiredBoundsMode(ApplicationViewBoundsMode.UseCoreWindow);
            if (!(Window.Current.Content is Frame frame))
            {
                frame = new Frame();
                Window.Current.Content = frame;
            }
            if (frame.Content == null)
            {
                frame.Navigate(typeof(MainPage), args.Arguments);
            }
            Window.Current.Activate();
        }
    }
}
