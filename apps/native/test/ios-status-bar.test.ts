import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../ios/Portico/${path}`, import.meta.url), 'utf8');

// UIKit ignores the application-wide status bar setters React Native uses, without an error. The Info.plist key, the root
// view controller and the module that feeds it only work together: without any one, every `<StatusBar>` changes nothing.
test('the iPhone and iPad app answers for its status bar through its root view controller', () => {
  assert.match(read('Info.plist'), /<key>UIViewControllerBasedStatusBarAppearance<\/key>\s*<true\/>/);
  const app = read('AppDelegate.swift');
  assert.match(app, /func createRootViewController\(\) -> UIViewController \{ PorticoRootViewController\(\) \}/);
  assert.match(app, /@objc\(getModuleClassFromName:\)[\s\S]*?"StatusBarManager" \? PorticoStatusBarManager\.self/);
  // The selectors React Native's `StatusBar` calls.
  for (const selector of ['setStyle:animated:', 'setHidden:withAnimation:']) assert.ok(app.includes(`@objc(${selector})`), selector);
});
