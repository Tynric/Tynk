// Finder entry point. The signed update payload contains the real window and menu bar app.
#import <Cocoa/Cocoa.h>

static void fail(NSString *reason) {
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"Could not start Tynk · Tynk 启动失败";
    alert.informativeText = reason;
    [alert runModal];
    [NSApp terminate:nil];
}

@interface Launcher : NSObject <NSApplicationDelegate>
@property (nonatomic, strong) NSTask *task;
@end

@implementation Launcher
- (void)applicationDidFinishLaunching:(NSNotification *)note {
    [self startOnPort:NSProcessInfo.processInfo.environment[@"PORT"] ?: @"4321"];
}

- (void)startOnPort:(NSString *)port {
    NSURL *root = NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent;
    NSFileManager *fs = NSFileManager.defaultManager;
    if (![fs isReadableFileAtPath:[root URLByAppendingPathComponent:@"tynk-launch.mjs"].path] ||
        ![fs isWritableFileAtPath:root.path]) {
        fail(@"Keep the entire Tynk folder together in a writable location.\n请将解压后的整个 Tynk 文件夹放在可写目录中，不要单独移动应用。");
        return;
    }
    NSString *node;
    for (NSString *file in @[@"/opt/homebrew/bin/node", @"/usr/local/bin/node", @"/opt/homebrew/opt/node@24/bin/node"]) {
        if ([fs isExecutableFileAtPath:file]) { node = file; break; }
    }
    if (!node) {
        fail(@"Install Node.js 24 or start from a terminal with node tynk-launch.mjs.\n请安装 Node.js 24，或在已配置 Node 的终端中运行 node tynk-launch.mjs。");
        return;
    }
    NSMutableDictionary *env = NSProcessInfo.processInfo.environment.mutableCopy;
    env[@"PATH"] = [node.stringByDeletingLastPathComponent stringByAppendingString:@":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"];
    env[@"TYNK_FOLLOW_APP"] = @"1";
    NSUserDefaults *desktopPrefs = [[NSUserDefaults alloc] initWithSuiteName:@"com.roundtable.desktop"];
    BOOL keepRunning = [desktopPrefs boolForKey:@"TynkKeepRunningOnQuit"];
    env[@"TYNK_KEEP_RUNNING_ON_QUIT"] = keepRunning ? @"1" : @"0";
    env[@"PORT"] = port;
    self.task = [NSTask new];
    self.task.executableURL = [NSURL fileURLWithPath:node];
    self.task.arguments = @[@"tynk-launch.mjs"];
    self.task.currentDirectoryURL = root;
    self.task.environment = env;
    self.task.standardOutput = NSFileHandle.fileHandleWithNullDevice;
    self.task.standardError = NSFileHandle.fileHandleWithNullDevice;
    __weak Launcher *weakSelf = self;
    self.task.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (task.terminationStatus == 0) [NSApp terminate:nil];
            else if (task.terminationStatus == 2 && [port isEqualToString:@"4321"]) {
                [NSApp activateIgnoringOtherApps:YES];
                NSAlert *alert = [[NSAlert alloc] init];
                alert.messageText = @"Port 4321 is busy · 端口 4321 已被占用";
                alert.informativeText = @"Open this copy on port 4399? It uses the data in this folder and leaves the previous service running.\n要使用 4399 端口启动吗？新版使用当前目录的数据，原服务继续运行。";
                [alert addButtonWithTitle:@"Use 4399 · 使用 4399"];
                [alert addButtonWithTitle:@"Cancel · 取消"];
                if ([alert runModal] == NSAlertFirstButtonReturn) [weakSelf startOnPort:@"4399"];
                else [NSApp terminate:nil];
            } else if (task.terminationStatus == 2 || task.terminationStatus == 3)
                fail(@"A Hub or another service is already running. Quit it first, or use a different PORT.\n已有服务运行，请先退出旧版或通过终端指定其他 PORT。");
            else fail(@"Check Node.js 24 and the update package. Run 启动 Tynk.command for details.\n请检查 Node.js 24 和更新包，双击「启动 Tynk.command」可查看详细错误。");
        });
    };
    NSError *error;
    if (![self.task launchAndReturnError:&error]) fail(error.localizedDescription);
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    for (NSRunningApplication *app in [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.roundtable.desktop"]) {
        if ([app.bundleURL.path hasPrefix:[NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent.path stringByAppendingString:@"/versions/"]])
            [NSWorkspace.sharedWorkspace openURL:app.bundleURL];
    }
    return YES;
}
- (void)applicationWillTerminate:(NSNotification *)note {
    if (self.task.running) [self.task terminate];
}
@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        Launcher *delegate = [Launcher new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
