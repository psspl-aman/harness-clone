import { describe, expect, it } from 'vitest';
import { fingerprint, OutputScanner, type DetectedError } from '../src/services/errors/matchers';

const scan = (text: string) => {
  const found: DetectedError[] = [];
  const s = new OutputScanner((e) => found.push(e));
  s.push(text);
  s.flush();
  return found;
};

describe('error matchers', () => {
  it('TypeScript (tsc and tsc --pretty)', () => {
    expect(
      scan("src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n"),
    ).toMatchObject([
      {
        matcher: 'typescript',
        filePath: 'src/app.ts',
        line: 12,
        column: 5,
        message: "TS2322: Type 'string' is not assignable to type 'number'.",
      },
    ]);
    expect(
      scan(
        "\u001b[96msrc/x.tsx\u001b[0m:\u001b[93m3\u001b[0m:\u001b[93m9\u001b[0m - \u001b[91merror\u001b[0m TS2304: Cannot find name 'foo'.",
      ),
    ).toMatchObject([{ filePath: 'src/x.tsx', line: 3, column: 9 }]);
  });

  it('Node exceptions with the first non-library frame', () => {
    const out =
      'TypeError: user.name is not a function\n    at greet (/work/app/src/greet.js:4:15)\n    at Object.<anonymous> (/work/app/index.js:2:1)\n';
    expect(scan(out)).toMatchObject([
      {
        matcher: 'js-exception',
        message: 'TypeError: user.name is not a function',
        filePath: '/work/app/src/greet.js',
        line: 4,
        column: 15,
      },
    ]);
    expect(scan('Error: boom\n    at foo (node:internal/x:1:1)\n')).toEqual([]);
  });

  it('Python tracebacks point at the last project frame', () => {
    const out =
      'Traceback (most recent call last):\n  File "app/main.py", line 10, in <module>\n    run()\n  File "/usr/lib/python3.12/site-packages/x.py", line 5, in run\nKeyError: \'user_id\'\n';
    expect(scan(out)).toMatchObject([
      {
        matcher: 'python-traceback',
        message: "KeyError: 'user_id'",
        filePath: 'app/main.py',
        line: 10,
      },
    ]);
    expect(scan("KeyError: 'x'\n")).toEqual([]); // no traceback → not an error report
  });

  it('Go, Rust and Java', () => {
    expect(scan('./main.go:12:2: undefined: foo\n')).toMatchObject([
      { matcher: 'go', filePath: 'main.go', line: 12, column: 2, message: 'undefined: foo' },
    ]);
    expect(
      scan('error[E0425]: cannot find value `x` in this scope\n --> src/main.rs:3:5\n'),
    ).toMatchObject([
      {
        matcher: 'rust',
        filePath: 'src/main.rs',
        line: 3,
        message: 'error[E0425]: cannot find value `x` in this scope',
      },
    ]);
    expect(scan('src/Main.java:7: error: cannot find symbol\n')).toMatchObject([
      { matcher: 'java', filePath: 'src/Main.java', line: 7 },
    ]);
    expect(
      scan(
        'Exception in thread "main" java.lang.IllegalStateException: bad\n\tat com.acme.App.run(App.java:42)\n',
      ),
    ).toMatchObject([
      {
        matcher: 'java',
        message: 'java.lang.IllegalStateException: bad',
        filePath: 'App.java',
        line: 42,
      },
    ]);
  });

  it('test runners and bundlers', () => {
    expect(
      scan('FAILED tests/test_api.py::test_create - AssertionError: 404 != 201\n'),
    ).toMatchObject([
      {
        matcher: 'test-failure',
        filePath: 'tests/test_api.py',
        message: 'Test failed: test_create — AssertionError: 404 != 201',
      },
    ]);
    expect(scan(' FAIL  src/sum.test.ts > adds numbers\n')).toMatchObject([
      { filePath: 'src/sum.test.ts' },
    ]);
    expect(scan(' × src/sum.test.ts > adds numbers 3ms\n')).toMatchObject([
      { message: 'Test failed: adds numbers' },
    ]);
    expect(scan('not ok 2 - greets by name\n')).toMatchObject([
      { message: 'Test failed: greets by name' },
    ]);
    expect(
      scan('12:00:01 [vite] Internal server error: Failed to resolve import "./missing"\n'),
    ).toMatchObject([{ matcher: 'bundler' }]);
    expect(scan("Module not found: Error: Can't resolve './Button'\n")).toMatchObject([
      { message: "Cannot resolve module './Button'" },
    ]);
  });

  it('handles chunked output, CRLF and ANSI; ignores normal logs', () => {
    const found: DetectedError[] = [];
    const s = new OutputScanner((e) => found.push(e));
    s.push('compiling...\r\nsrc/a.ts(1,1): err');
    s.push("or TS1005: ';' expected.\r\nready in 300ms\n");
    expect(found).toMatchObject([{ filePath: 'src/a.ts', message: "TS1005: ';' expected." }]);
    expect(found[0]!.excerpt).toContain('compiling...');
    expect(scan('Server listening on http://localhost:3000\nGET / 200 4ms\n')).toEqual([]);
  });

  it('iOS/Xcode/Swift', () => {
    expect(
      scan("/Users/me/App/ViewController.swift:42:9: error: cannot find 'foo' in scope\n"),
    ).toMatchObject([
      {
        matcher: 'xcode',
        filePath: '/Users/me/App/ViewController.swift',
        line: 42,
        column: 9,
        message: "cannot find 'foo' in scope",
      },
    ]);
    expect(
      scan("/Users/me/App/AppDelegate.m:10:5: error: use of undeclared identifier 'bar'\n"),
    ).toMatchObject([{ matcher: 'xcode', line: 10, column: 5 }]);
    expect(
      scan(
        'error: Signing for "App" requires a development team. Select a development team in the Signing & Capabilities editor.\n',
      ),
    ).toMatchObject([
      { matcher: 'xcode', message: expect.stringContaining('requires a development team') },
    ]);
    expect(
      scan(
        'error: No signing certificate "iOS Development" found: No "iOS Development" signing certificate matching team ID "ABCDE12345" with a private key was found.\n',
      ),
    ).toMatchObject([
      { matcher: 'xcode', message: expect.stringContaining('No signing certificate') },
    ]);
    expect(
      scan(
        "error: No profiles for 'com.example.app' were found: Xcode couldn't find any iOS App Development profiles matching 'com.example.app'.\n",
      ),
    ).toMatchObject([{ matcher: 'xcode', message: expect.stringContaining('No profiles for') }]);
    expect(
      scan('xcodebuild: error: The project named "App" does not contain a scheme named "Foo".\n'),
    ).toMatchObject([
      { matcher: 'xcode', message: expect.stringContaining('does not contain a scheme') },
    ]);
    expect(
      scan('xcrun: error: unable to find utility "simctl", not a developer tool or in PATH\n'),
    ).toMatchObject([{ matcher: 'xcode', message: expect.stringContaining('xcrun:') }]);
    expect(scan('** BUILD FAILED **\n')).toMatchObject([
      { matcher: 'xcode', message: 'Xcode build failed' },
    ]);
  });

  it('Android/Gradle (Kotlin itself is already covered by the Java matcher)', () => {
    expect(
      scan(
        "FAILURE: Build failed with an exception.\n\n* What went wrong:\nExecution failed for task ':app:compileDebugKotlin'.\n",
      ),
    ).toMatchObject([
      { matcher: 'gradle', message: "Execution failed for task ':app:compileDebugKotlin'." },
    ]);
    expect(
      scan("Could not resolve all files for configuration ':app:debugRuntimeClasspath'.\n"),
    ).toMatchObject([
      { matcher: 'gradle', message: expect.stringContaining('debugRuntimeClasspath') },
    ]);
    expect(scan('> Could not find com.example:library:1.0.\n')).toMatchObject([
      { matcher: 'gradle', message: 'Could not resolve dependency: com.example:library:1.0' },
    ]);
    expect(
      scan(
        'SDK location not found. Define a valid SDK location with an ANDROID_HOME environment variable.\n',
      ),
    ).toMatchObject([
      { matcher: 'gradle', message: expect.stringContaining('SDK location not found') },
    ]);
    expect(
      scan("ERROR: JAVA_HOME is not set and no 'java' command could be found in your PATH.\n"),
    ).toMatchObject([{ matcher: 'gradle' }]);
    expect(scan('error: device offline\n')).toMatchObject([
      { matcher: 'gradle', message: 'device offline' },
    ]);
    expect(
      scan('error: device unauthorized. Please check the confirmation dialog on your device.\n'),
    ).toMatchObject([{ matcher: 'gradle', message: expect.stringContaining('unauthorized') }]);
    // Kotlin's own compiler errors are the EXISTING 'java' matcher, not duplicated here.
    expect(scan('e: file:///work/app/src/Main.kt:12:5: Unresolved reference: foo\n')).toMatchObject(
      [{ matcher: 'java', filePath: '/work/app/src/Main.kt', line: 12 }],
    );
  });

  it('Flutter/Dart', () => {
    expect(
      scan("lib/main.dart:12:5: Error: The getter 'foo' isn't defined for the class 'Bar'.\n"),
    ).toMatchObject([
      {
        matcher: 'flutter',
        filePath: 'lib/main.dart',
        line: 12,
        column: 5,
        message: "The getter 'foo' isn't defined for the class 'Bar'.",
      },
    ]);
    expect(
      scan("  error • Undefined name 'foo'. • lib/main.dart:12:5 • undefined_identifier\n"),
    ).toMatchObject([
      {
        matcher: 'flutter',
        filePath: 'lib/main.dart',
        line: 12,
        column: 5,
        message: "Undefined name 'foo'.",
      },
    ]);
    expect(
      scan(
        "Because myapp depends on package_foo any which doesn't exist (could not find package package_foo at https://pub.dev), version solving failed.\n",
      ),
    ).toMatchObject([
      { matcher: 'flutter', message: expect.stringContaining('version solving failed') },
    ]);
  });

  it('React Native/Metro', () => {
    expect(scan('error: App.js: Unexpected token, expected "," (10:5)\n')).toMatchObject([
      {
        matcher: 'metro',
        filePath: 'App.js',
        line: 10,
        column: 5,
        message: 'Unexpected token, expected ","',
      },
    ]);
    expect(
      scan('error: Unable to resolve module `./Foo` from `App.js`: Foo could not be found\n'),
    ).toMatchObject([
      {
        matcher: 'metro',
        filePath: 'App.js',
        message: 'Unable to resolve module `./Foo` from App.js',
      },
    ]);
  });

  it('Expo', () => {
    expect(
      scan(
        'CommandError: Xcode 14 or newer is required to run `npx expo run:ios`. Download it from the App Store.\n',
      ),
    ).toMatchObject([
      { matcher: 'expo', message: expect.stringContaining('Xcode 14 or newer is required') },
    ]);
  });

  it('avoids false positives on ordinary application logs, even mentioning "error"/"failed"', () => {
    expect(scan("print('error: user not found')\n")).toEqual([]);
    expect(scan('[INFO] Build failed because the user cancelled\n')).toEqual([]);
    expect(scan('D/MyApp: error loading preferences, using defaults\n')).toEqual([]);
    expect(scan('console.log("CommandError handled gracefully")\n')).toEqual([]);
    expect(scan('I/flutter: Error state reached, retrying in 3s\n')).toEqual([]);
    // A bare "* What went wrong:" with no Gradle banner before it still only reports the
    // very next line once, and only because of that specific adjacency — a coincidental
    // app log reading exactly that text immediately followed by another line would be rare
    // enough to accept, consistent with every other look-back matcher already in this file
    // (python-traceback, rust, java).
  });

  it('overlapping patterns across frameworks in the same build output are each reported once', () => {
    const out = [
      '> Task :app:compileDebugKotlin',
      'e: file:///work/app/src/Main.kt:12:5: Unresolved reference: foo',
      '> Task :app:compileDebugKotlin FAILED',
      '',
      'FAILURE: Build failed with an exception.',
      '',
      '* What went wrong:',
      "Execution failed for task ':app:compileDebugKotlin'.",
      '',
    ].join('\n');
    const found = scan(out);
    expect(found.map((e) => e.matcher)).toEqual(['java', 'gradle']);
  });

  it('fingerprints group repeats but keep different files apart', () => {
    const a = fingerprint({
      matcher: 'typescript',
      filePath: 'a.ts',
      message: "TS2322: Type 'x' not assignable (line 12)",
    });
    const b = fingerprint({
      matcher: 'typescript',
      filePath: 'a.ts',
      message: "TS2322: Type 'y' not assignable (line 40)",
    });
    const c = fingerprint({
      matcher: 'typescript',
      filePath: 'b.ts',
      message: "TS2322: Type 'x' not assignable (line 12)",
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
