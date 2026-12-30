/**
 * BLE Abstraction Layer
 *
 * Provides a unified interface for BLE communication across platforms:
 * - Native (iOS/Android): react-native-ble-plx
 * - Browser: Web Bluetooth API
 * - Node.js: webbluetooth npm package
 */

// Public types — legacy BLEAdapter (preserved through Phase 2)
export type {
  BLEAdapter,
  Device,
  ConnectionState,
  NotificationCallback,
  ConnectionStateCallback,
  ConnectOptions,
  BLEServiceConfig,
} from './types';

// Public types — Phase 0 BluetoothHost + Peripheral split
export type {
  BluetoothHost,
  Peripheral,
  Discovery,
  PeripheralStatus,
  PeripheralStatusCallback,
  PeripheralWriteOptions,
  HostScanOptions,
} from './types';
export { LinkNotClosed, PeripheralLost, PeripheralRebound } from './types';

// Phase 0 legacy shim — wraps an existing BLEAdapter as Host + Peripheral.
// Re-exported so consumers building custom hosts can compose with it.
export { LegacyAdapterHost, LegacyAdapterPeripheral } from './legacy-shim';
export type { LegacyAdapterHostOptions } from './legacy-shim';

// Phase 1 (2026-05-08): noble-backed Node host + peripheral. Available
// behind `platform: 'node-noble'` opt-in. Default `'node'` platform
// remains on webbluetooth until Phase 4 promotes this. Implements the
// Phase 0 BluetoothHost/Peripheral interfaces directly (no legacy
// BLEAdapter shim).
export { NobleHost, NoblePeripheral, __setNobleModuleForTesting } from './node-noble';
export type {
  NobleHostConfig,
  NobleBindingType,
  NoblePeripheralLike,
  NobleCharacteristicLike,
  NobleLike,
} from './node-noble';

// Platform adapters. Native adapter is type-only here to avoid eagerly
// loading `react-native-ble-plx` for non-RN consumers; the value is
// reachable via the `@voltras/node-sdk/native` subpath.
export { WebBLEAdapter } from './web';
export { NodeBLEAdapter, type NodeBLEConfig, type DeviceChooser } from './node';
export type { NativeBLEAdapter, NativeAdapterConfig } from './native';
export {
  MockBLEAdapter,
  type MockBLEConfig,
  type MockSessionConfig,
  type PlannedRepProfile,
  createMultiSetScenario,
  createPauseSetScenario,
  createTempoScenario,
  createShortRestScenario,
} from './mock';
export { ReplayBLEAdapter, type ReplayBLEAdapterOptions } from './replay';

// Internal exports (for subclassing if needed, but not part of main API)
// BaseBLEAdapter and WebBluetoothBase are intentionally not exported from main index

import type { BLEAdapter, BLEServiceConfig } from './types';
import { WebBLEAdapter } from './web';
import { NodeBLEAdapter } from './node';

/**
 * Full configuration for creating a BLE adapter.
 */
export interface CreateBLEAdapterConfig {
  /** BLE service configuration (UUIDs, device name prefix) */
  ble: BLEServiceConfig;
}

/**
 * Detect if running in Node.js environment.
 */
function isNodeEnvironment(): boolean {
  return (
    typeof process !== 'undefined' && process.versions != null && process.versions.node != null
  );
}

/**
 * Detect if running in browser environment.
 */
function isBrowserEnvironment(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof navigator !== 'undefined'
  );
}

/**
 * Create a BLE adapter based on the current environment.
 *
 * Environment detection:
 * - Web browser: WebBLEAdapter (Web Bluetooth API)
 * - Node.js: NodeBLEAdapter (webbluetooth package)
 *
 * NOTE: For React Native, import and instantiate NativeBLEAdapter directly.
 * This factory is for web/Node.js environments only.
 *
 * @param config Adapter configuration including BLE service UUIDs
 * @returns BLEAdapter instance appropriate for the current environment
 */
export function createBLEAdapter(config: CreateBLEAdapterConfig): BLEAdapter {
  if (isNodeEnvironment() && !isBrowserEnvironment()) {
    return new NodeBLEAdapter({ ble: config.ble });
  }

  if (isBrowserEnvironment()) {
    return new WebBLEAdapter({ ble: config.ble });
  }

  throw new Error(
    'Unknown environment. For React Native, import NativeBLEAdapter directly from @voltras/node-sdk/react-native'
  );
}
