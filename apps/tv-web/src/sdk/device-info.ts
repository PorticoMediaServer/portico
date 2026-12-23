import {deviceInfo} from '../platform/active';

/**
 * `@amazon-devices/react-native-device-info`: what the platform adapter knows of the device
 * (`TvWebPlatformAdapter.getDeviceInfo`).
 */
const DeviceInfo = {
  getDeviceName: async (): Promise<string> => (await deviceInfo()).deviceName ?? '',
  getModel: async (): Promise<string> => (await deviceInfo()).model ?? '',
  getSystemVersion: (): string => '',
  getBuildIdSync: (): string => '',
  getTotalMemory: async (): Promise<number> => (await deviceInfo()).memoryBytes ?? 0,
};

export default DeviceInfo;
