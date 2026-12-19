import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import * as vegaDevicePlatform from '../src/overrides/native-next/platform/device-platform.ts';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(appDir, '../..');
const overrideRoots = [
  {overrideRoot: path.join(appDir, 'src/overrides/native-next'), targetRoot: path.join(repoRoot, 'apps/native/src-next'), required: true},
  {overrideRoot: path.join(appDir, 'src/overrides/packages'), targetRoot: path.join(repoRoot, 'packages'), required: false},
] as const;

function addBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) addBindingNames(element.name, out);
  }
}

function resolveLocalModule(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
  return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

/**
 * Extracts all runtime value export names from a TypeScript/TSX source string (excluding type-only
 * exports such as `export type`, `export interface`, `export type { ... }`, inline `type`
 * specifiers, and ambient `declare` statements). When `filePath` is provided, local `export * from`
 * barrels are followed recursively.
 */
function extractRuntimeExportsFromSource(
  source: string,
  filePath = 'module.ts',
  seen: Set<string> = new Set(),
): Set<string> {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
  const exports = new Set<string>();

  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExport = mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    const isDefault = mods?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
    const isDeclare = mods?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false;

    if (ts.isExportAssignment(stmt)) {
      if (!stmt.isExportEquals) exports.add('default');
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      if (stmt.exportClause) {
        if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (!el.isTypeOnly) exports.add(el.name.text);
          }
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          exports.add(stmt.exportClause.name.text);
        }
      } else if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveLocalModule(filePath, stmt.moduleSpecifier.text);
        if (target) {
          for (const name of collectRuntimeExports(target, seen)) exports.add(name);
        }
      }
      continue;
    }

    if (!isExport || isDeclare) continue;
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) continue;

    if (isDefault) {
      exports.add('default');
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) addBindingNames(decl.name, exports);
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      exports.add(stmt.name.text);
    }
  }

  return exports;
}

function collectRuntimeExports(filePath: string, seen: Set<string> = new Set()): Set<string> {
  const abs = path.resolve(filePath);
  if (seen.has(abs)) return new Set();
  seen.add(abs);
  return extractRuntimeExportsFromSource(fs.readFileSync(abs, 'utf8'), abs, seen);
}

function walkTypeScriptFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkTypeScriptFiles(full));
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) files.push(full);
  }
  return files.sort();
}

test('runtime export extractor captures all value export forms and ignores type-only exports', () => {
  const sample = `
    export const alpha = 1, {beta, gamma: renamedGamma} = {beta: 2, gamma: 3};
    export let mutableVal = 4;
    export function fnExport() {}
    export class ClassExport {}
    export enum EnumExport { A = 'a' }
    export default function defaultFn() {}
    const localA = 1;
    const localB = 2;
    export {localA, localB as aliasedB, type IgnoredInlineType};
    export * as nsExport from './other';
    export type IgnoredType = string;
    export interface IgnoredInterface { x: number; }
    export type {IgnoredReExportType} from './types';
    export declare const IgnoredAmbient: string;
  `;
  const found = [...extractRuntimeExportsFromSource(sample)].sort();
  assert.deepEqual(found, [
    'ClassExport',
    'EnumExport',
    'aliasedB',
    'alpha',
    'beta',
    'default',
    'fnExport',
    'localA',
    'mutableVal',
    'nsExport',
    'renamedGamma',
  ]);
});

test('every Vega override under src/overrides exports all runtime values of its shared counterpart', () => {
  const failures: string[] = [];
  let checked = 0;

  for (const {overrideRoot, targetRoot, required} of overrideRoots) {
    const overrides = walkTypeScriptFiles(overrideRoot);
    if (required) {
      assert.ok(overrides.length > 0, `expected at least one Vega override under ${path.relative(appDir, overrideRoot)}`);
    }

    for (const overrideFile of overrides) {
      checked++;
      const relative = path.relative(overrideRoot, overrideFile);
      const stem = relative.replace(/\.tsx?$/, '');
      const sharedFile = ['.ts', '.tsx']
        .map(ext => path.join(targetRoot, stem + ext))
        .find(candidate => fs.existsSync(candidate));

      assert.ok(sharedFile, `orphaned Vega override has no shared counterpart: ${path.relative(appDir, overrideFile)}`);

      const sharedExports = collectRuntimeExports(sharedFile);
      const overrideExports = collectRuntimeExports(overrideFile);
      const missing = [...sharedExports].filter(name => !overrideExports.has(name)).sort();
      if (missing.length > 0) {
        failures.push(`${path.relative(appDir, overrideFile)} is missing runtime exports: ${missing.join(', ')}`);
      }
    }
  }

  assert.ok(checked > 0, 'expected at least one Vega override to be checked');
  assert.deepEqual(failures, [], `Vega override export parity failures:\n${failures.join('\n')}`);
});

test('Vega device-platform override reports television device class', () => {
  assert.equal(vegaDevicePlatform.nativeDeviceClass, 'television');
  assert.equal(vegaDevicePlatform.devicePlatform, 'vega');
  assert.equal(vegaDevicePlatform.isTablet, false);
});
