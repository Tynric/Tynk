#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <UserNotifications/UserNotifications.h>
#import <unistd.h>
#import <signal.h>
#import <sys/socket.h>
#import <netinet/in.h>
#import <arpa/inet.h>

@interface TynkWebView : WKWebView
@property (nonatomic, strong) NSEvent *lastMouseDownEvent;
@end

@implementation TynkWebView
- (void)mouseDown:(NSEvent *)event {
    self.lastMouseDownEvent = event;
    [super mouseDown:event];
}
@end

@interface AppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate>
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) TynkWebView *webView;
@property (nonatomic, strong) NSURL *hubURL;
@property (nonatomic, strong) NSStatusItem *statusItem;
@property (nonatomic, strong) NSMenuItem *summaryItem, *attentionItem, *showItem, *retryItem, *restartHubMenuItem, *openDataMenuItem, *keepRunningMenuItem, *stopHubMenuItem;
@property (nonatomic, copy) NSDictionary *pendingTarget;
@property (nonatomic, copy) NSString *themeChoice;
@property (nonatomic, copy) NSString *themeResolved;
@property (nonatomic) BOOL chinese, hasSnapshot, keepRunningOnQuit, showingOfflinePage;
@property (nonatomic) NSInteger failures, hubPort;
@property (nonatomic, strong) NSTimer *retryTimer;
@property (nonatomic, strong) NSTask *embeddedHubTask;
@property (nonatomic, copy) NSString *standaloneDataDir;
@property (nonatomic, strong) dispatch_source_t sigtermSource;
@property (nonatomic, strong) dispatch_source_t sigintSource;
@end

@implementation AppDelegate

- (NSString *)embeddedNodePath {
    return [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"node/node"];
}

- (NSString *)embeddedHubEntryPath {
    return [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"hub/server/dist/index.js"];
}

- (NSString *)embeddedMuseLoginPath {
    return [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"Contents/Helpers/muse-login"];
}

- (BOOL)hasEmbeddedHub {
    NSFileManager *fs = [NSFileManager defaultManager];
    return [fs isExecutableFileAtPath:[self embeddedNodePath]] &&
           [fs isReadableFileAtPath:[self embeddedHubEntryPath]];
}

- (NSString *)resolveStandaloneDataDir {
    NSString *overrideDir = NSProcessInfo.processInfo.environment[@"TYNK_DATA_DIR"];
    NSString *dir = overrideDir.length
        ? overrideDir
        : [[NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/Tynk"]
              stringByAppendingPathComponent:@"data"];
    NSFileManager *fs = [NSFileManager defaultManager];
    [fs createDirectoryAtPath:[dir stringByAppendingPathComponent:@"logs"]
  withIntermediateDirectories:YES
                   attributes:@{NSFilePosixPermissions: @(0700)}
                        error:nil];
    return dir;
}

- (BOOL)isSafeExternalWebURL:(NSURL *)url {
    if (!url) return NO;
    NSString *scheme = url.scheme.lowercaseString;
    return [scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"];
}

- (NSString *)resolveUserLoginPathWithExtra:(NSString *)extraDir {
    NSMutableArray<NSString *> *parts = [NSMutableArray array];
    if (extraDir.length) [parts addObject:extraDir];

    // Query user's login shell PATH with a short timeout so packaged app discovers nvm/volta/homebrew/pnpm CLIs.
    NSTask *shellTask = [[NSTask alloc] init];
    shellTask.executableURL = [NSURL fileURLWithPath:@"/bin/zsh"];
    shellTask.arguments = @[@"-l", @"-c", @"printenv PATH"];
    NSPipe *outPipe = [NSPipe pipe];
    shellTask.standardOutput = outPipe;
    shellTask.standardError = NSFileHandle.fileHandleWithNullDevice;
    if ([shellTask launchAndReturnError:nil]) {
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        shellTask.terminationHandler = ^(NSTask *t) {
            dispatch_semaphore_signal(sem);
        };
        if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.0 * NSEC_PER_SEC))) == 0) {
            NSData *data = [outPipe.fileHandleForReading readDataToEndOfFile];
            NSString *raw = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            raw = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
            if (raw.length) {
                for (NSString *seg in [raw componentsSeparatedByString:@":"]) {
                    if (seg.length) [parts addObject:seg];
                }
            }
        } else if (shellTask.running) {
            [shellTask terminate];
        }
    }

    NSString *home = NSHomeDirectory();
    NSArray<NSString *> *defaults = @[
        [home stringByAppendingPathComponent:@".local/bin"],
        [home stringByAppendingPathComponent:@".npm-global/bin"],
        [home stringByAppendingPathComponent:@".volta/bin"],
        [home stringByAppendingPathComponent:@".bun/bin"],
        [home stringByAppendingPathComponent:@"Library/pnpm"],
        [home stringByAppendingPathComponent:@".cargo/bin"],
        @"/opt/homebrew/bin",
        @"/usr/local/bin",
        @"/usr/bin",
        @"/bin",
        @"/usr/sbin",
        @"/sbin",
    ];
    [parts addObjectsFromArray:defaults];

    NSMutableOrderedSet<NSString *> *dedup = [NSMutableOrderedSet orderedSetWithArray:parts];
    return [[dedup array] componentsJoinedByString:@":"];
}

// Returns: 0 = no response / free, 1 = matching Tynk Hub for expectedDataDir, 2 = busy by another service/dataDir
- (NSInteger)probeHubPort:(NSInteger)port expectedDataDir:(NSString *)expectedDataDir {
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld/api/health", (long)port]];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.timeoutInterval = 0.8;
    __block NSInteger status = 0;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    [[NSURLSession.sharedSession dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        NSHTTPURLResponse *httpResp = [resp isKindOfClass:NSHTTPURLResponse.class] ? (NSHTTPURLResponse *)resp : nil;
        if (!err && httpResp && httpResp.statusCode == 200 && data) {
            NSDictionary *info = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            if ([info isKindOfClass:NSDictionary.class] && [info[@"service"] isEqual:@"ai-roundtable-mcp-hub"]) {
                NSString *actualDir = [info[@"dataDir"] isKindOfClass:NSString.class] ? info[@"dataDir"] : @"";
                NSString *canonActual = actualDir.stringByResolvingSymlinksInPath;
                NSString *canonExpected = expectedDataDir.stringByResolvingSymlinksInPath;
                if (canonActual.length && [canonActual isEqualToString:canonExpected]) {
                    status = 1;
                } else {
                    status = 2;
                }
            } else {
                status = 2;
            }
        } else if (!err && httpResp) {
            status = 2;
        }
        dispatch_semaphore_signal(sem);
    }] resume];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.2 * NSEC_PER_SEC)));
    if (status != 0) return status;

    // Check raw TCP port availability so non-HTTP listeners don't collide.
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return 0;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    int bindRes = bind(fd, (struct sockaddr *)&addr, sizeof(addr));
    close(fd);
    return (bindRes == 0) ? 0 : 2;
}

- (NSInteger)pickFreeLoopbackPort {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return 4399;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = 0;
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
        socklen_t len = sizeof(addr);
        if (getsockname(fd, (struct sockaddr *)&addr, &len) == 0) {
            NSInteger chosen = ntohs(addr.sin_port);
            close(fd);
            return chosen > 0 ? chosen : 4399;
        }
    }
    close(fd);
    return 4399;
}

- (void)showStartingSplash {
    self.showingOfflinePage = NO;
    NSString *title = [self local:@"Starting Tynk…" zh:@"正在启动 Tynk…"];
    NSString *sub = [self local:@"Initializing local workspace & SQLite storage" zh:@"正在初始化本机协作服务与数据库"];
    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><meta charset='utf-8'><style>"
        "body{font:14px -apple-system;color-scheme:light dark;display:grid;place-content:center;height:95vh;text-align:center;margin:0}"
        "h2{margin:0 0 8px;font-weight:600}p{opacity:.65;margin:0;font-size:13px}</style>"
        "<main><h2>%@</h2><p>%@</p></main>", title, sub];
    [self.webView loadHTMLString:html baseURL:nil];
}

- (void)startEmbeddedHubAndLoad {
    [self showStartingSplash];
    NSString *dataDir = self.standaloneDataDir ?: [self resolveStandaloneDataDir];
    self.standaloneDataDir = dataDir;
    NSInteger preferredPort = self.hubPort > 0 ? self.hubPort : 4321;

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSInteger chosenPort = preferredPort;
        NSInteger probe = [self probeHubPort:preferredPort expectedDataDir:dataDir];
        if (probe == 1) {
            dispatch_async(dispatch_get_main_queue(), ^{
                self.hubPort = chosenPort;
                self.hubURL = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld", (long)chosenPort]];
                [self loadHub];
            });
            return;
        }
        if (probe == 2) {
            NSInteger altProbe = [self probeHubPort:4399 expectedDataDir:dataDir];
            if (altProbe == 1) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    self.hubPort = 4399;
                    self.hubURL = [NSURL URLWithString:@"http://127.0.0.1:4399"];
                    [self loadHub];
                });
                return;
            }
            chosenPort = (altProbe == 0) ? 4399 : [self pickFreeLoopbackPort];
        }

        NSString *nodeBin = [self embeddedNodePath];
        NSString *entryJs = [self embeddedHubEntryPath];
        NSString *hubCwd = [[entryJs stringByDeletingLastPathComponent] stringByDeletingLastPathComponent];
        NSString *logsDir = [dataDir stringByAppendingPathComponent:@"logs"];
        NSString *outPath = [logsDir stringByAppendingPathComponent:@"hub.out.log"];
        NSString *errPath = [logsDir stringByAppendingPathComponent:@"hub.err.log"];
        NSFileManager *fs = [NSFileManager defaultManager];
        if (![fs fileExistsAtPath:outPath]) [fs createFileAtPath:outPath contents:nil attributes:@{NSFilePosixPermissions: @(0600)}];
        if (![fs fileExistsAtPath:errPath]) [fs createFileAtPath:errPath contents:nil attributes:@{NSFilePosixPermissions: @(0600)}];
        NSFileHandle *outHandle = [NSFileHandle fileHandleForWritingAtPath:outPath];
        NSFileHandle *errHandle = [NSFileHandle fileHandleForWritingAtPath:errPath];
        [outHandle seekToEndOfFile];
        [errHandle seekToEndOfFile];

        NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
        env[@"PORT"] = [NSString stringWithFormat:@"%ld", (long)chosenPort];
        env[@"TYNK_LISTEN"] = @"127.0.0.1";
        env[@"TYNK_DATA_DIR"] = dataDir;
        env[@"TYNK_KEEP_RUNNING"] = self.keepRunningOnQuit ? @"1" : @"0";
        NSString *buildVer = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleVersion"] ?: @"26000";
        env[@"TYNK_RELEASE_BUILD"] = buildVer;
        NSString *museLoginBin = [self embeddedMuseLoginPath];
        if ([fs isExecutableFileAtPath:museLoginBin]) {
            env[@"TYNK_MUSE_LOGIN_BIN"] = museLoginBin;
        }
        env[@"PATH"] = [self resolveUserLoginPathWithExtra:[nodeBin stringByDeletingLastPathComponent]];

        NSTask *task = [[NSTask alloc] init];
        task.executableURL = [NSURL fileURLWithPath:nodeBin];
        task.arguments = @[entryJs];
        task.currentDirectoryURL = [NSURL fileURLWithPath:hubCwd];
        task.environment = env;
        task.standardInput = NSFileHandle.fileHandleWithNullDevice;
        task.standardOutput = outHandle ?: NSFileHandle.fileHandleWithNullDevice;
        task.standardError = errHandle ?: NSFileHandle.fileHandleWithNullDevice;

        NSError *launchErr = nil;
        if (![task launchAndReturnError:&launchErr]) {
            dispatch_async(dispatch_get_main_queue(), ^{
                self.hubPort = chosenPort;
                self.hubURL = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld", (long)chosenPort]];
                [self loadHub];
            });
            return;
        }
        self.embeddedHubTask = task;

        // Wait up to 15 seconds for embedded Hub health check
        for (int i = 0; i < 60; i++) {
            if (!task.running) break;
            if ([self probeHubPort:chosenPort expectedDataDir:dataDir] == 1) break;
            usleep(250000);
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            self.hubPort = chosenPort;
            self.hubURL = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld", (long)chosenPort]];
            [self loadHub];
        });
    });
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    NSInteger hubPort = [defaults integerForKey:@"TynHubPort"];
    if (hubPort < 1 || hubPort > 65535) hubPort = 4321;
    self.hubPort = hubPort;
    self.hubURL = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld", (long)hubPort]];
    self.chinese = [defaults boolForKey:@"TynkChinese"];
    self.keepRunningOnQuit = [defaults boolForKey:@"TynkKeepRunningOnQuit"];
    self.themeChoice = [defaults stringForKey:@"TynkThemeChoice"] ?: @"system";
    self.themeResolved = [defaults stringForKey:@"TynkThemeResolved"] ?: @"";
    UNUserNotificationCenter.currentNotificationCenter.delegate = self;
    [self installTerminationSignalHandlers];
    [self makeStatusMenu];
    [self setupMenu];
    [self setupWindow];
    if ([self hasEmbeddedHub]) {
        self.standaloneDataDir = [self resolveStandaloneDataDir];
        [self startEmbeddedHubAndLoad];
    } else {
        [self loadHub];
    }
}

- (void)installTerminationSignalHandlers {
    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    __weak typeof(self) weakSelf = self;
    self.sigtermSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.sigtermSource, ^{
        (void)weakSelf;
        [NSApp terminate:nil];
    });
    dispatch_resume(self.sigtermSource);
    self.sigintSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.sigintSource, ^{
        (void)weakSelf;
        [NSApp terminate:nil];
    });
    dispatch_resume(self.sigintSource);
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    if (![self hasEmbeddedHub] || self.keepRunningOnQuit) return;
    if (!self.embeddedHubTask || !self.embeddedHubTask.running) return;
    // Gracefully flush SQLite via /api/system/shutdown before terminating.
    NSURL *shutdownURL = [self.hubURL URLByAppendingPathComponent:@"api/system/shutdown"];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:shutdownURL];
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    NSDictionary *bodyObj = self.standaloneDataDir.length ? @{@"dataDir": self.standaloneDataDir} : @{};
    req.HTTPBody = [NSJSONSerialization dataWithJSONObject:bodyObj options:0 error:nil];
    req.timeoutInterval = 2.0;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    [[NSURLSession.sharedSession dataTaskWithRequest:req completionHandler:^(NSData *d, NSURLResponse *r, NSError *e) {
        dispatch_semaphore_signal(sem);
    }] resume];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.2 * NSEC_PER_SEC)));
    for (int i = 0; i < 15 && self.embeddedHubTask.running; i++) {
        usleep(100000);
    }
    if (self.embeddedHubTask.running) {
        [self.embeddedHubTask terminate];
    }
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    if (!flag) {
        [self.window makeKeyAndOrderFront:nil];
    }
    return YES;
}

- (BOOL)isResolvedDark {
    if ([self.themeResolved isEqualToString:@"dark"]) return YES;
    if ([self.themeResolved isEqualToString:@"light"]) return NO;
    if ([self.themeChoice isEqualToString:@"dark"]) return YES;
    if ([self.themeChoice isEqualToString:@"light"]) return NO;
    NSAppearanceName best = [NSApp.effectiveAppearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
    return [best isEqualToString:NSAppearanceNameDarkAqua];
}

- (void)applyThemeAppearance {
    if (!self.window) return;
    if ([self.themeChoice isEqualToString:@"dark"]) {
        self.window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    } else if ([self.themeChoice isEqualToString:@"light"]) {
        self.window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
    } else {
        self.window.appearance = nil;
    }
    if ([self isResolvedDark]) {
        self.window.backgroundColor = [NSColor colorWithSRGBRed:0.055 green:0.067 blue:0.086 alpha:1.0];
    } else {
        self.window.backgroundColor = [NSColor colorWithSRGBRed:0.988 green:0.988 blue:0.984 alpha:1.0];
    }
}

- (void)setupWindow {
    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    if ([NSProcessInfo.processInfo.environment[@"TYNK_DEBUG"] isEqualToString:@"1"]) {
        [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
    }

    WKUserContentController *ucc = config.userContentController;
    [ucc addScriptMessageHandler:self name:@"windowControl"];
    [ucc addScriptMessageHandler:self name:@"tynk"];
    NSString *version = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"2.6.0";
    NSString *desktopFlagJS = [NSString stringWithFormat:
        @"window.__TYNK_DESKTOP__ = true;"
         "window.__TYNK_PLATFORM__ = 'darwin';"
         "window.__TYNK_VERSION__ = '%@';"
         "document.documentElement.classList.add('tynk-desktop');", version];
    WKUserScript *desktopScript = [[WKUserScript alloc]
        initWithSource:desktopFlagJS
         injectionTime:WKUserScriptInjectionTimeAtDocumentStart
      forMainFrameOnly:YES];
    [ucc addUserScript:desktopScript];

    NSRect contentRect = NSMakeRect(0, 0, 1360, 860);
    self.window = [[NSWindow alloc]
        initWithContentRect:contentRect
                  styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                             NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable |
                             NSWindowStyleMaskFullSizeContentView)
                    backing:NSBackingStoreBuffered
                      defer:NO];
    self.window.title = @"Tynk";
    self.window.titleVisibility = NSWindowTitleHidden;
    self.window.titlebarAppearsTransparent = YES;
    self.window.movableByWindowBackground = NO;
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"TynkSeamlessToolbar"];
    self.window.toolbar = toolbar;
    if (@available(macOS 11.0, *)) {
        self.window.toolbarStyle = NSWindowToolbarStyleUnified;
        self.window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    }
    [self applyThemeAppearance];
    self.window.minSize = NSMakeSize(960, 620);
    self.window.delegate = self;
    [self.window center];
    [self.window setFrameAutosaveName:@"AIRoundtableMainWindow"];
    self.window.releasedWhenClosed = NO;

    self.webView = [[TynkWebView alloc] initWithFrame:contentRect configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    [self.webView setValue:@NO forKey:@"drawsBackground"];

    double savedZoom = [[NSUserDefaults standardUserDefaults] doubleForKey:@"TynkPageZoom"];
    if (savedZoom >= 0.7 && savedZoom <= 1.5) {
        self.webView.pageZoom = savedZoom;
    }

    self.window.contentView = self.webView;
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (NSString *)local:(NSString *)en zh:(NSString *)zh {
    return self.chinese ? zh : en;
}

- (void)showWorkspace:(id)sender {
    [NSApp activateIgnoringOtherApps:YES];
    if (self.window.miniaturized) [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
}

- (void)openAttention:(id)sender {
    [self showWorkspace:nil];
    [self emit:@"tynk-notice-open" detail:@{}];
}

- (void)triggerWebAction:(NSString *)action {
    [self showWorkspace:nil];
    [self emit:@"tynk-action" detail:@{@"action": action}];
}

- (void)openSettingsAction:(id)sender {
    [self triggerWebAction:@"settings"];
}

- (void)newChatAction:(id)sender {
    [self triggerWebAction:@"new-chat"];
}

- (void)quickSearchAction:(id)sender {
    [self triggerWebAction:@"search"];
}

- (void)toggleSidebarAction:(id)sender {
    [self triggerWebAction:@"toggle-sidebar"];
}

- (void)openActivityAction:(id)sender {
    [self triggerWebAction:@"activity"];
}

- (void)setZoomLevel:(CGFloat)zoom {
    CGFloat clamped = MAX(0.7, MIN(1.5, zoom));
    self.webView.pageZoom = clamped;
    [[NSUserDefaults standardUserDefaults] setDouble:clamped forKey:@"TynkPageZoom"];
}

- (void)zoomIn:(id)sender {
    [self setZoomLevel:self.webView.pageZoom + 0.1];
}

- (void)zoomOut:(id)sender {
    [self setZoomLevel:self.webView.pageZoom - 0.1];
}

- (void)zoomReset:(id)sender {
    [self setZoomLevel:1.0];
}

- (NSString *)hubLaunchAgentPlistPath {
    return [NSHomeDirectory() stringByAppendingPathComponent:@"Library/LaunchAgents/com.roundtable.mcp-hub.plist"];
}

- (BOOL)hasHubLaunchAgent {
    return [self hasEmbeddedHub] || [[NSFileManager defaultManager] fileExistsAtPath:[self hubLaunchAgentPlistPath]];
}

- (void)restartLocalHub:(id)sender {
    if ([self hasEmbeddedHub]) {
        if (self.embeddedHubTask && self.embeddedHubTask.running) {
            [self.embeddedHubTask terminate];
        }
        self.embeddedHubTask = nil;
        self.failures = 0;
        [self startEmbeddedHubAndLoad];
        return;
    }
    NSString *plist = [self hubLaunchAgentPlistPath];
    if (![[NSFileManager defaultManager] fileExistsAtPath:plist]) {
        [self loadHub];
        return;
    }
    NSString *domain = [NSString stringWithFormat:@"gui/%u", getuid()];
    NSString *target = [NSString stringWithFormat:@"%@/com.roundtable.mcp-hub", domain];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSTask *kick = [[NSTask alloc] init];
        kick.executableURL = [NSURL fileURLWithPath:@"/bin/launchctl"];
        kick.arguments = @[@"kickstart", @"-k", target];
        [kick launchAndReturnError:nil];
        [kick waitUntilExit];
        if (kick.terminationStatus != 0) {
            NSTask *boot = [[NSTask alloc] init];
            boot.executableURL = [NSURL fileURLWithPath:@"/bin/launchctl"];
            boot.arguments = @[@"bootstrap", domain, plist];
            [boot launchAndReturnError:nil];
            [boot waitUntilExit];
        }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            self.failures = 0;
            [self loadHub];
        });
    });
}

- (void)openDataFolder:(id)sender {
    NSURL *healthURL = [self.hubURL URLByAppendingPathComponent:@"api/health"];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:healthURL];
    req.timeoutInterval = 2.0;
    [[NSURLSession.sharedSession dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        NSString *dir = nil;
        if (!err && data) {
            NSDictionary *info = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            if ([info isKindOfClass:NSDictionary.class] && [info[@"dataDir"] isKindOfClass:NSString.class]) {
                dir = info[@"dataDir"];
            }
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            if (dir.length && [[NSFileManager defaultManager] fileExistsAtPath:dir]) {
                [[NSWorkspace sharedWorkspace] openURL:[NSURL fileURLWithPath:dir]];
            } else {
                NSAlert *alert = [[NSAlert alloc] init];
                alert.messageText = [self local:@"Data folder unavailable" zh:@"暂时无法定位数据目录"];
                alert.informativeText = [self local:@"Ensure the local Hub is running and try again." zh:@"请确认本机 Hub 正在运行后再试。"];
                [alert runModal];
            }
        });
    }] resume];
}

- (void)makeStatusMenu {
    self.statusItem = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    NSMenu *menu = [NSMenu new];
    menu.autoenablesItems = NO;
    self.summaryItem = [menu addItemWithTitle:@"Tynk" action:nil keyEquivalent:@""];
    self.summaryItem.enabled = NO;
    self.attentionItem = [menu addItemWithTitle:@"" action:@selector(openAttention:) keyEquivalent:@""];
    self.attentionItem.target = self;
    [menu addItem:NSMenuItem.separatorItem];
    self.showItem = [menu addItemWithTitle:@"" action:@selector(showWorkspace:) keyEquivalent:@""];
    self.showItem.target = self;
    self.retryItem = [menu addItemWithTitle:@"" action:@selector(reloadPage:) keyEquivalent:@""];
    self.retryItem.target = self;
    self.restartHubMenuItem = [menu addItemWithTitle:@"" action:@selector(restartLocalHub:) keyEquivalent:@""];
    self.restartHubMenuItem.target = self;
    self.openDataMenuItem = [menu addItemWithTitle:@"" action:@selector(openDataFolder:) keyEquivalent:@""];
    self.openDataMenuItem.target = self;
    [menu addItem:NSMenuItem.separatorItem];
    self.keepRunningMenuItem = [menu addItemWithTitle:@"" action:@selector(toggleKeepRunningOnQuit:) keyEquivalent:@""];
    self.keepRunningMenuItem.target = self;
    self.stopHubMenuItem = [menu addItemWithTitle:@"" action:@selector(stopHubAndQuit:) keyEquivalent:@""];
    self.stopHubMenuItem.target = self;
    self.statusItem.menu = menu;
    [self updateStatus:NO active:0 attention:0];
}

- (void)toggleKeepRunningOnQuit:(id)sender {
    self.keepRunningOnQuit = !self.keepRunningOnQuit;
    [NSUserDefaults.standardUserDefaults setBool:self.keepRunningOnQuit forKey:@"TynkKeepRunningOnQuit"];
    [NSUserDefaults.standardUserDefaults synchronize];
    self.keepRunningMenuItem.state = self.keepRunningOnQuit ? NSControlStateValueOn : NSControlStateValueOff;
    [self setupMenu];
    NSURL *cfgURL = [self.hubURL URLByAppendingPathComponent:@"api/system/keep-running"];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:cfgURL];
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    NSData *payload = [NSJSONSerialization dataWithJSONObject:@{@"keepRunning": @(self.keepRunningOnQuit)} options:0 error:nil];
    req.HTTPBody = payload;
    req.timeoutInterval = 2.0;
    [[NSURLSession.sharedSession dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
    }] resume];
}

- (void)showStopFailureAlert:(NSString *)reason {
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = [self local:@"Could not confirm Full Stop" zh:@"无法确认后台 Hub 已完全停止"];
    alert.informativeText = reason;
    [alert addButtonWithTitle:[self local:@"Retry" zh:@"重试"]];
    [alert addButtonWithTitle:[self local:@"Quit Window Only" zh:@"仅关闭窗口"]];
    [alert addButtonWithTitle:[self local:@"Cancel" zh:@"取消"]];
    NSModalResponse resp = [alert runModal];
    if (resp == NSAlertFirstButtonReturn) {
        [self stopHubAndQuit:nil];
    } else if (resp == NSAlertSecondButtonReturn) {
        [NSApp terminate:nil];
    }
}

- (void)stopHubAndQuit:(id)sender {
    NSURL *healthURL = [self.hubURL URLByAppendingPathComponent:@"api/health"];
    NSMutableURLRequest *healthReq = [NSMutableURLRequest requestWithURL:healthURL];
    healthReq.HTTPMethod = @"GET";
    healthReq.timeoutInterval = 3.0;
    NSURLSessionDataTask *healthTask = [NSURLSession.sharedSession dataTaskWithRequest:healthReq completionHandler:^(NSData *hData, NSURLResponse *hResp, NSError *hErr) {
        NSHTTPURLResponse *httpHealth = [hResp isKindOfClass:NSHTTPURLResponse.class] ? (NSHTTPURLResponse *)hResp : nil;
        if (hErr && ([hErr.domain isEqualToString:NSURLErrorDomain] && hErr.code == NSURLErrorCannotConnectToHost)) {
            dispatch_async(dispatch_get_main_queue(), ^{
                [NSApp terminate:nil];
            });
            return;
        }
        NSDictionary *info = (hData && httpHealth.statusCode == 200)
            ? [NSJSONSerialization JSONObjectWithData:hData options:0 error:nil]
            : nil;
        if (![info isKindOfClass:NSDictionary.class] || ![info[@"service"] isEqual:@"ai-roundtable-mcp-hub"]) {
            NSString *msg = [self local:@"The service on this port could not be verified as this Tynk Hub. Refusing to claim a full stop."
                                     zh:@"未能校验当前端口的服务身份为本 Tynk Hub，已中止停止操作以避免误停其他服务。"];
            dispatch_async(dispatch_get_main_queue(), ^{
                [self showStopFailureAlert:msg];
            });
            return;
        }
        NSString *verifiedDataDir = [info[@"dataDir"] isKindOfClass:NSString.class] ? info[@"dataDir"] : @"";
        NSURL *shutdownURL = [self.hubURL URLByAppendingPathComponent:@"api/system/shutdown"];
        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:shutdownURL];
        req.HTTPMethod = @"POST";
        [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
        NSDictionary *bodyObj = verifiedDataDir.length ? @{@"dataDir": verifiedDataDir} : @{};
        req.HTTPBody = [NSJSONSerialization dataWithJSONObject:bodyObj options:0 error:nil];
        req.timeoutInterval = 5.0;
        NSURLSessionDataTask *stopTask = [NSURLSession.sharedSession dataTaskWithRequest:req completionHandler:^(NSData *sData, NSURLResponse *sResp, NSError *sErr) {
            NSHTTPURLResponse *httpStop = [sResp isKindOfClass:NSHTTPURLResponse.class] ? (NSHTTPURLResponse *)sResp : nil;
            NSDictionary *sJson = sData ? [NSJSONSerialization JSONObjectWithData:sData options:0 error:nil] : nil;
            BOOL ok = !sErr && httpStop.statusCode == 200 && [sJson isKindOfClass:NSDictionary.class] && [sJson[@"ok"] boolValue];
            dispatch_async(dispatch_get_main_queue(), ^{
                if (ok) {
                    [NSApp terminate:nil];
                } else {
                    NSString *detail = sErr ? sErr.localizedDescription
                        : [NSString stringWithFormat:@"HTTP %ld", (long)(httpStop ? httpStop.statusCode : 0)];
                    NSString *msg = [NSString stringWithFormat:
                        [self local:@"Shutdown request failed (%@). The Hub may still be running in the background."
                                 zh:@"停止请求未获确认（%@），后台 Hub 可能仍在运行。"], detail];
                    [self showStopFailureAlert:msg];
                }
            });
        }];
        [stopTask resume];
    }];
    [healthTask resume];
}

- (void)updateStatus:(BOOL)online active:(NSInteger)active attention:(NSInteger)attention {
    self.statusItem.button.image = [NSImage imageWithSystemSymbolName:!online ? @"wifi.slash" :
        (attention ? @"exclamationmark.circle.fill" : @"bubble.left.and.bubble.right") accessibilityDescription:@"Tynk"];
    self.statusItem.button.title = online && attention ? [NSString stringWithFormat:@" %ld", (long)attention] : @"";
    self.summaryItem.title = online
        ? [NSString stringWithFormat:[self local:@"Tynk · %ld active tasks" zh:@"Tynk · %ld 项任务执行中"], (long)active]
        : [self local:@"Tynk · Hub disconnected" zh:@"Tynk · Hub 未连接"];
    self.statusItem.button.toolTip = self.summaryItem.title;
    self.attentionItem.title = [NSString stringWithFormat:[self local:@"Review pending items (%ld)" zh:@"查看待处理事项 (%ld)"], (long)attention];
    self.attentionItem.enabled = online && attention > 0;
    self.showItem.title = [self local:@"Open Tynk" zh:@"打开 Tynk"];
    self.retryItem.title = [self local:@"Reconnect" zh:@"重新连接"];
    self.retryItem.hidden = online;
    self.restartHubMenuItem.title = [self local:@"Restart Local Hub" zh:@"重启本机 Hub"];
    self.restartHubMenuItem.hidden = ![self hasHubLaunchAgent];
    self.openDataMenuItem.title = [self local:@"Open Data Folder" zh:@"打开数据目录"];
    self.openDataMenuItem.enabled = online;
    self.keepRunningMenuItem.title = [self local:@"Keep Hub running on quit" zh:@"退出后继续运行"];
    self.keepRunningMenuItem.state = self.keepRunningOnQuit ? NSControlStateValueOn : NSControlStateValueOff;
    self.stopHubMenuItem.title = [self local:@"Stop Hub & Quit" zh:@"完全停止"];
    NSApp.dockTile.badgeLabel = online && attention ? @(attention).stringValue : nil;
}

- (BOOL)isHub:(NSURL *)url {
    return [url.scheme isEqualToString:self.hubURL.scheme] &&
        [url.host isEqualToString:self.hubURL.host] && [url.port isEqualToNumber:self.hubURL.port];
}

- (void)emit:(NSString *)name detail:(NSDictionary *)detail {
    if (![self isHub:self.webView.URL]) return;
    [self.webView callAsyncJavaScript:@"window.dispatchEvent(new CustomEvent(name, {detail: data}))"
                           arguments:@{@"name":name, @"data":detail}
                             inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

- (void)reportPermission {
    [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        UNAuthorizationStatus status = settings.authorizationStatus;
        NSString *state = status == UNAuthorizationStatusNotDetermined ? @"ask" :
            (status == UNAuthorizationStatusAuthorized || status == UNAuthorizationStatusProvisional ? @"granted" : @"denied");
        dispatch_async(dispatch_get_main_queue(), ^{
            [self emit:@"tynk-permission" detail:@{@"state":state}];
        });
    }];
}

- (void)handleCompanion:(NSDictionary *)body action:(NSString *)action {
    if ([action isEqualToString:@"status"]) {
        if (![body[@"active"] isKindOfClass:NSNumber.class] ||
            ![body[@"attention"] isKindOfClass:NSNumber.class] ||
            ![body[@"connected"] isKindOfClass:NSNumber.class]) return;
        BOOL zh = [body[@"language"] isEqual:@"zh"];
        if (self.chinese != zh) {
            self.chinese = zh;
            [NSUserDefaults.standardUserDefaults setBool:zh forKey:@"TynkChinese"];
            [self setupMenu];
        }
        [self updateStatus:[body[@"connected"] boolValue] active:[body[@"active"] integerValue]
                 attention:[body[@"attention"] integerValue]];
        self.hasSnapshot = [body[@"connected"] boolValue] && [body[@"loaded"] isEqual:@YES];
        if (self.pendingTarget && self.hasSnapshot) {
            [self emit:@"tynk-notice-open" detail:self.pendingTarget];
            self.pendingTarget = nil;
        }
    } else if ([action isEqualToString:@"theme"]) {
        NSString *choice = [body[@"choice"] isKindOfClass:NSString.class] ? body[@"choice"] : @"system";
        NSString *resolved = [body[@"resolved"] isKindOfClass:NSString.class] ? body[@"resolved"] : @"";
        if (![@[@"system", @"light", @"dark"] containsObject:choice]) choice = @"system";
        if (![@[@"light", @"dark"] containsObject:resolved]) resolved = @"";
        self.themeChoice = choice;
        self.themeResolved = resolved;
        NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
        [defaults setObject:choice forKey:@"TynkThemeChoice"];
        [defaults setObject:resolved forKey:@"TynkThemeResolved"];
        [self applyThemeAppearance];
    } else if ([action isEqualToString:@"permission"]) {
        [self reportPermission];
    } else if ([action isEqualToString:@"request"]) {
        [UNUserNotificationCenter.currentNotificationCenter requestAuthorizationWithOptions:UNAuthorizationOptionAlert
            completionHandler:^(BOOL granted, NSError *error) {
                [self reportPermission];
            }];
    } else if ([action isEqualToString:@"chime"]) {
        [[NSSound soundNamed:@"Pop"] play];
    } else if ([action isEqualToString:@"notify"]) {
        for (NSString *key in @[@"room", @"id", @"title", @"tab"]) {
            if (![body[key] isKindOfClass:NSString.class] || [body[key] length] > 160) return;
        }
        if (![@[@"chat", @"progress"] containsObject:body[@"tab"]]) return;
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = body[@"title"];
        content.userInfo = @{@"room":body[@"room"], @"id":body[@"id"], @"tab":body[@"tab"]};
        content.threadIdentifier = body[@"room"];
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString
                                                                           content:content trigger:nil];
        [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request withCompletionHandler:nil];
    }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completion {
    completion(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completion {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSDictionary *target = response.notification.request.content.userInfo;
        [self showWorkspace:nil];
        if (self.hasSnapshot) [self emit:@"tynk-notice-open" detail:target];
        else self.pendingTarget = target;
        completion();
    });
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (!message.frameInfo.isMainFrame || ![self isHub:message.frameInfo.request.URL]) return;
    if (![message.body isKindOfClass:[NSDictionary class]]) return;
    NSString *action = message.body[@"action"];
    if (![action isKindOfClass:NSString.class]) return;
    if ([message.name isEqualToString:@"tynk"]) {
        [self handleCompanion:message.body action:action];
        return;
    }
    if (![message.name isEqualToString:@"windowControl"]) return;
    if ([action isEqualToString:@"drag"]) {
        if (([NSEvent pressedMouseButtons] & 1) != 0) {
            NSEvent *event = self.webView.lastMouseDownEvent ?: NSApp.currentEvent;
            if (event) {
                [self.window performWindowDragWithEvent:event];
            }
        }
    } else if ([action isEqualToString:@"zoom"]) {
        [self.window performZoom:nil];
    }
}

- (void)windowWillEnterFullScreen:(NSNotification *)notification {
    [self.webView evaluateJavaScript:@"document.documentElement.classList.add('tynk-fullscreen')" completionHandler:nil];
}

- (void)windowWillExitFullScreen:(NSNotification *)notification {
    [self.webView evaluateJavaScript:@"document.documentElement.classList.remove('tynk-fullscreen')" completionHandler:nil];
}

- (void)loadHub {
    [self.retryTimer invalidate];
    self.hasSnapshot = NO;
    NSURLRequest *req = [NSURLRequest requestWithURL:self.hubURL
                                         cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                     timeoutInterval:10.0];
    [self.webView loadRequest:req];
}

- (void)selectProjectView:(NSMenuItem *)sender {
    if (![self.webView.URL.host isEqualToString:self.hubURL.host] ||
        ![self.webView.URL.port isEqualToNumber:self.hubURL.port]) return;
    NSString *event = [NSString stringWithFormat:@"window.dispatchEvent(new CustomEvent('tynk-view',{detail:%ld}))", (long)sender.tag];
    [self.webView evaluateJavaScript:event completionHandler:nil];
}

- (void)reloadPage:(id)sender {
    self.failures = 0;
    [self.retryTimer invalidate];
    NSString *scheme = self.webView.URL.scheme;
    if (!scheme || ![scheme hasPrefix:@"http"]) {
        [self loadHub];
        return;
    }
    [self.webView reload];
}

- (void)openInBrowser:(id)sender {
    [[NSWorkspace sharedWorkspace] openURL:self.hubURL];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (error.code == NSURLErrorCancelled) return;
    [self.retryTimer invalidate];
    [self updateStatus:NO active:0 attention:0];
    self.failures++;
    BOOL retrying = self.failures <= 4;
    NSString *restartButton = (!retrying && [self hasHubLaunchAgent])
        ? [NSString stringWithFormat:@"<a class='btn primary' href='tynk-local://restart-hub'>%@</a> ",
            [self local:@"Restart Local Hub" zh:@"重启本机 Hub"]]
        : @"";
    NSString *html = [NSString stringWithFormat:@"<!doctype html><meta charset='utf-8'><style>"
        "body{font:14px -apple-system;color-scheme:light dark;display:grid;place-content:center;height:95vh;text-align:center;margin:0}"
        "p{opacity:.75;max-width:480px;line-height:1.6}code{user-select:all;opacity:.7;font-size:12px}"
        ".actions{display:flex;gap:10px;justify-content:center;margin-top:16px}"
        ".btn{padding:7px 14px;border-radius:9px;text-decoration:none;border:1px solid color-mix(in srgb,currentColor 20%%,transparent);color:inherit;font-size:13px}"
        ".btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}</style>"
        "<main><h2>%@</h2><code>%@ · %ld</code><p>%@</p><div class='actions'>%@<a class='btn' href='%@'>%@</a></div></main>",
        retrying ? [self local:@"Connecting to Tynk…" zh:@"正在连接 Tynk…"] :
            [self local:@"Local Hub unavailable" zh:@"本机 Hub 未响应"],
        self.hubURL.absoluteString, (long)error.code,
        retrying ? [self local:@"Retrying in 1.5 seconds." zh:@"1.5 秒后自动重试。"] :
            [self local:@"Click Restart Local Hub below, or check the Hub process and port."
                    zh:@"可以点击下方「重启本机 Hub」尝试恢复，或检查后台 Hub 进程与端口。"],
        restartButton,
        self.hubURL.absoluteString, [self local:@"Retry now" zh:@"立即重试"]];
    self.showingOfflinePage = YES;
    [webView loadHTMLString:html baseURL:nil];
    if (!retrying) return;
    __weak typeof(self) weakSelf = self;
    self.retryTimer = [NSTimer scheduledTimerWithTimeInterval:1.5 repeats:NO block:^(NSTimer *timer) {
        [weakSelf loadHub];
    }];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if ([self isHub:webView.URL]) {
        self.showingOfflinePage = NO;
        [self.retryTimer invalidate];
        self.failures = 0;
    }
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    [self updateStatus:NO active:0 attention:0];
    [self loadHub];
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = navigationAction.request.URL;
    if ([url.scheme isEqualToString:@"tynk-local"] && [url.host isEqualToString:@"restart-hub"]) {
        decisionHandler(WKNavigationActionPolicyCancel);
        if (self.showingOfflinePage) {
            [self restartLocalHub:nil];
        }
        return;
    }
    if (@available(macOS 11.3, *)) {
        if (navigationAction.shouldPerformDownload) {
            decisionHandler(WKNavigationActionPolicyDownload);
            return;
        }
    }
    if (navigationAction.navigationType == WKNavigationTypeLinkActivated && [self isHub:url]) {
        [self.retryTimer invalidate];
        self.failures = 0;
    }
    NSString *scheme = url.scheme.lowercaseString;
    if ([scheme isEqualToString:@"about"] || [scheme isEqualToString:@"blob"] || [scheme isEqualToString:@"data"]) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    if (![self isSafeExternalWebURL:url]) {
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    NSString *host = url.host.lowercaseString;
    if (host && ![host isEqualToString:@"127.0.0.1"] && ![host isEqualToString:@"localhost"]) {
        [[NSWorkspace sharedWorkspace] openURL:url];
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    if (@available(macOS 11.3, *)) {
        if (!navigationResponse.canShowMIMEType) {
            decisionHandler(WKNavigationResponsePolicyDownload);
            return;
        }
    }
    decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView navigationAction:(WKNavigationAction *)navigationAction didBecomeDownload:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    download.delegate = self;
}

- (void)webView:(WKWebView *)webView navigationResponse:(WKNavigationResponse *)navigationResponse didBecomeDownload:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    download.delegate = self;
}

- (void)download:(WKDownload *)download
decideDestinationUsingResponse:(NSURLResponse *)response
suggestedFilename:(NSString *)suggestedFilename
completionHandler:(void (^)(NSURL * _Nullable destination))completionHandler API_AVAILABLE(macos(11.3)) {
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.canCreateDirectories = YES;
    panel.nameFieldStringValue = suggestedFilename.length ? suggestedFilename : @"tynk-export.txt";
    NSURL *downloadsDir = [NSFileManager.defaultManager URLsForDirectory:NSDownloadsDirectory inDomains:NSUserDomainMask].firstObject;
    if (downloadsDir) panel.directoryURL = downloadsDir;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        if (result == NSModalResponseOK && panel.URL) {
            // WKDownload fails if destination already exists; NSSavePanel already confirmed overwrite.
            [NSFileManager.defaultManager removeItemAtURL:panel.URL error:nil];
            completionHandler(panel.URL);
        } else {
            completionHandler(nil);
        }
    }];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resumeData API_AVAILABLE(macos(11.3)) {
    if (error.code == NSURLErrorCancelled) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSAlert *alert = [[NSAlert alloc] init];
        alert.alertStyle = NSAlertStyleWarning;
        alert.messageText = [self local:@"Download failed" zh:@"保存文件失败"];
        alert.informativeText = error.localizedDescription ?: @"";
        [alert beginSheetModalForWindow:self.window completionHandler:nil];
    });
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    NSURL *url = navigationAction.request.URL;
    if ([self isSafeExternalWebURL:url]) {
        [[NSWorkspace sharedWorkspace] openURL:url];
    }
    return nil;
}

- (void)webView:(WKWebView *)webView
runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(NSArray<NSURL *> * _Nullable URLs))completionHandler {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        if (result == NSModalResponseOK) {
            completionHandler(panel.URLs);
        } else {
            completionHandler(nil);
        }
    }];
}

- (void)webView:(WKWebView *)webView
runJavaScriptAlertPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(void))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"Tynk";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:[self local:@"OK" zh:@"好"]];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
        completionHandler();
    }];
}

- (void)webView:(WKWebView *)webView
runJavaScriptConfirmPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(BOOL result))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"Tynk";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:[self local:@"Confirm" zh:@"确定"]];
    [alert addButtonWithTitle:[self local:@"Cancel" zh:@"取消"]];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
        completionHandler(returnCode == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)webView
runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
defaultText:(NSString *)defaultText
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(NSString * _Nullable result))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"Tynk";
    alert.informativeText = prompt ?: @"";
    NSTextField *input = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 280, 24)];
    input.stringValue = defaultText ?: @"";
    alert.accessoryView = input;
    [alert addButtonWithTitle:[self local:@"Confirm" zh:@"确定"]];
    [alert addButtonWithTitle:[self local:@"Cancel" zh:@"取消"]];
    [alert.window setInitialFirstResponder:input];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
        completionHandler(returnCode == NSAlertFirstButtonReturn ? input.stringValue : nil);
    }];
}

- (void)setupMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];

    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"Tynk"];
    NSMenuItem *settingsItem = [appMenu addItemWithTitle:[self local:@"Settings…" zh:@"设置…"] action:@selector(openSettingsAction:) keyEquivalent:@","];
    settingsItem.target = self;
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:[self local:@"Open in Browser" zh:@"在浏览器中打开"] action:@selector(openInBrowser:) keyEquivalent:@"o"];
    if ([self hasHubLaunchAgent]) {
        NSMenuItem *restartItem = [appMenu addItemWithTitle:[self local:@"Restart Local Hub" zh:@"重启本机 Hub"] action:@selector(restartLocalHub:) keyEquivalent:@""];
        restartItem.target = self;
    }
    NSMenuItem *dataItem = [appMenu addItemWithTitle:[self local:@"Open Data Folder" zh:@"打开数据目录"] action:@selector(openDataFolder:) keyEquivalent:@""];
    dataItem.target = self;
    [appMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *keepItem = [appMenu addItemWithTitle:[self local:@"Keep Hub running on quit" zh:@"退出后继续运行"] action:@selector(toggleKeepRunningOnQuit:) keyEquivalent:@""];
    keepItem.target = self;
    keepItem.state = self.keepRunningOnQuit ? NSControlStateValueOn : NSControlStateValueOff;
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:[self local:@"Hide Tynk" zh:@"隐藏 Tynk"] action:@selector(hide:) keyEquivalent:@"h"];
    [appMenu addItemWithTitle:(self.keepRunningOnQuit ? [self local:@"Quit Interface" zh:@"退出界面"] : [self local:@"Quit Tynk" zh:@"退出 Tynk"]) action:@selector(terminate:) keyEquivalent:@"q"];
    NSMenuItem *stopAllItem = [appMenu addItemWithTitle:[self local:@"Stop Hub & Quit" zh:@"完全停止"] action:@selector(stopHubAndQuit:) keyEquivalent:@""];
    stopAllItem.target = self;
    appItem.submenu = appMenu;
    [mainMenu addItem:appItem];

    NSMenuItem *fileItem = [[NSMenuItem alloc] init];
    NSMenu *fileMenu = [[NSMenu alloc] initWithTitle:[self local:@"File" zh:@"文件"]];
    NSMenuItem *newChatItem = [fileMenu addItemWithTitle:[self local:@"New Chat" zh:@"新建对话"] action:@selector(newChatAction:) keyEquivalent:@"n"];
    newChatItem.target = self;
    [fileMenu addItem:[NSMenuItem separatorItem]];
    [fileMenu addItemWithTitle:[self local:@"Close Window" zh:@"关闭窗口"] action:@selector(performClose:) keyEquivalent:@"w"];
    fileItem.submenu = fileMenu;
    [mainMenu addItem:fileItem];

    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:[self local:@"Edit" zh:@"编辑"]];
    [editMenu addItemWithTitle:[self local:@"Undo" zh:@"撤销"] action:NSSelectorFromString(@"undo:") keyEquivalent:@"z"];
    [editMenu addItemWithTitle:[self local:@"Redo" zh:@"重做"] action:NSSelectorFromString(@"redo:") keyEquivalent:@"Z"];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:[self local:@"Cut" zh:@"剪切"] action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:[self local:@"Copy" zh:@"拷贝"] action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:[self local:@"Paste" zh:@"粘贴"] action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:[self local:@"Select All" zh:@"全选"] action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;
    [mainMenu addItem:editItem];

    NSMenuItem *viewItem = [[NSMenuItem alloc] init];
    NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:[self local:@"View" zh:@"视图"]];
    NSMenuItem *searchItem = [viewMenu addItemWithTitle:[self local:@"Quick Search…" zh:@"快速搜索…"] action:@selector(quickSearchAction:) keyEquivalent:@"k"];
    searchItem.target = self;
    NSMenuItem *sidebarItem = [viewMenu addItemWithTitle:[self local:@"Toggle Sidebar" zh:@"收起或展开侧栏"] action:@selector(toggleSidebarAction:) keyEquivalent:@"b"];
    sidebarItem.target = self;
    NSMenuItem *activityItem = [viewMenu addItemWithTitle:[self local:@"Activity Center" zh:@"通知中心"] action:@selector(openActivityAction:) keyEquivalent:@"j"];
    activityItem.target = self;
    [viewMenu addItem:[NSMenuItem separatorItem]];
    NSArray<NSString *> *titles = @[[self local:@"Chat" zh:@"项目群聊"], [self local:@"Progress" zh:@"团队进展"], [self local:@"Map" zh:@"项目地图"], [self local:@"Files" zh:@"资料夹"], [self local:@"Overview" zh:@"总控工作台"]];
    for (NSUInteger index = 0; index < titles.count; index++) {
        NSMenuItem *item = [viewMenu addItemWithTitle:titles[index]
                                                action:@selector(selectProjectView:)
                                         keyEquivalent:[NSString stringWithFormat:@"%ld", (long)index + 1]];
        item.tag = index;
        item.target = self;
    }
    [viewMenu addItem:[NSMenuItem separatorItem]];
    [viewMenu addItemWithTitle:[self local:@"Reload" zh:@"刷新页面"] action:@selector(reloadPage:) keyEquivalent:@"r"];
    NSMenuItem *zoomInItem = [viewMenu addItemWithTitle:[self local:@"Zoom In" zh:@"放大界面"] action:@selector(zoomIn:) keyEquivalent:@"+"];
    zoomInItem.target = self;
    NSMenuItem *zoomOutItem = [viewMenu addItemWithTitle:[self local:@"Zoom Out" zh:@"缩小界面"] action:@selector(zoomOut:) keyEquivalent:@"-"];
    zoomOutItem.target = self;
    NSMenuItem *zoomResetItem = [viewMenu addItemWithTitle:[self local:@"Actual Size" zh:@"恢复默认缩放"] action:@selector(zoomReset:) keyEquivalent:@"0"];
    zoomResetItem.target = self;
    [viewMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *fsItem = [viewMenu addItemWithTitle:[self local:@"Toggle Full Screen" zh:@"切换全屏"] action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    fsItem.keyEquivalentModifierMask = NSEventModifierFlagControl | NSEventModifierFlagCommand;
    viewItem.submenu = viewMenu;
    [mainMenu addItem:viewItem];

    NSMenuItem *winItem = [[NSMenuItem alloc] init];
    NSMenu *winMenu = [[NSMenu alloc] initWithTitle:[self local:@"Window" zh:@"窗口"]];
    [winMenu addItemWithTitle:[self local:@"Minimize" zh:@"最小化"] action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [winMenu addItemWithTitle:[self local:@"Zoom" zh:@"缩放窗口"] action:@selector(performZoom:) keyEquivalent:@""];
    [winMenu addItem:[NSMenuItem separatorItem]];
    [winMenu addItemWithTitle:[self local:@"Bring All to Front" zh:@"前置全部窗口"] action:@selector(arrangeInFront:) keyEquivalent:@""];
    winItem.submenu = winMenu;
    [mainMenu addItem:winItem];

    NSApp.mainMenu = mainMenu;
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        AppDelegate *delegate = [[AppDelegate alloc] init];
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app run];
    }
    return 0;
}
