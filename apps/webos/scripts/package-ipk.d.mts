// Types for `package-ipk.mjs`, for the tests and the type check.
export type AppInfo = Readonly<Record<string, unknown> & {id?: unknown; version?: unknown; title?: unknown}>;
export type TarEntry = Readonly<{name: string; type: string; mode: number; data: Buffer}>;

export const APP_FOLDER: string;
export const PICTURES: Readonly<Record<'icon' | 'largeIcon' | 'splashBackground', readonly [number, number]>>;
export function appinfoProblems(appinfo: unknown): string[];
export function pngSize(data: Buffer | undefined): [number, number] | undefined;
export function appFilesProblems(appinfo: AppInfo, files: ReadonlyMap<string, Buffer>): string[];
export function tarGz(entries: readonly Readonly<{name: string; data?: Buffer}>[], mtime: number): Buffer;
export function readTarGz(archive: Buffer): TarEntry[];
export function arArchive(members: readonly Readonly<{name: string; data: Buffer}>[], mtime: number): Buffer;
export function readAr(archive: Buffer): {name: string; data: Buffer}[];
export function buildIpk(appinfo: AppInfo, files: ReadonlyMap<string, Buffer>, options?: Readonly<{mtime?: number}>): Buffer;
export function controlFields(text: string): Record<string, string>;
export function ipkProblems(archive: Buffer): string[];
export function collectApp(folder?: string): {appinfo: AppInfo; files: Map<string, Buffer>};
export function buildTime(env?: Readonly<Record<string, string | undefined>>, nowMs?: number): number;
export function packageApp(folder?: string, options?: Readonly<{mtime?: number}>): string;
