export type ZipEntry = Readonly<{name: string; data: Uint8Array}>;
export type ReadEntry = Readonly<{name: string; data: Buffer; directory: boolean}>;
export type XmlElement = Readonly<{name: string; attributes: Readonly<Record<string, string>>; children: readonly XmlElement[]; text: string}>;

export const REQUIRED_PRIVILEGES: readonly string[];
export const PRELAUNCH_KEY: string;
export const WEBAPIS_SCRIPT: string;
export const DEBUG_HOOK: string;

export function crc32(bytes: Uint8Array): number;
export function entryNameProblem(name: string): string | undefined;
export function writeZip(entries: readonly ZipEntry[]): Buffer;
export function readZip(archive: Uint8Array): ReadEntry[];
export function parseXml(source: string): XmlElement;
export function configProblems(xml: string, options?: {files?: ReadonlyMap<string, Buffer>; version?: string}): string[];
export function pageReferences(html: string): string[];
export function withWebapis(html: string): string;
export function hasDebugHook(files: ReadonlyMap<string, Buffer>): boolean;
export function packageProblems(archive: Uint8Array, options?: {version?: string; debug?: boolean}): {problems: string[]; files: Map<string, Buffer>; signed: boolean};
