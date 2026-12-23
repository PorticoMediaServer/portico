import './src-next/platform/device-kind';
import './src-next/platform/legacy-events';
import './src-next/platform/random-id';
import '@bacons/text-decoder/install';
import 'react-native-url-polyfill/auto';
import './src-next/platform/error-capture';
import {AppRegistry, Platform} from 'react-native';
import App from './App';
import {name as appName} from './app.json';

AppRegistry.registerComponent(appName, () => App);

// Android stops JavaScript's timers while no activity is resumed unless a headless task is running,
// and the queue needs them to open the next track with the screen off. Native code starts this task
// and ends it, so the promise never settles by itself.
if (Platform.OS === 'android') {
  AppRegistry.registerHeadlessTask('PorticoBackgroundPlayback', () => () => new Promise(() => {}));
}
