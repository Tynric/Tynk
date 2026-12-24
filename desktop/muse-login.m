#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface MuseLoginDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) NSTextField *statusLabel;
@property (nonatomic, strong) NSButton *captureButton;
@property (nonatomic, strong) NSTimer *pollTimer;
@property (nonatomic, strong) NSMutableArray<NSWindow *> *popupWindows;
@property (nonatomic) NSInteger hubPort;
@property (nonatomic, copy) NSString *accountId;
@property (nonatomic, copy) NSString *accountName;
@property (nonatomic, copy) NSString *lastCheckedCookie;
@property (nonatomic) BOOL checking;
@property (nonatomic) BOOL succeeded;
@end

@implementation MuseLoginDelegate

- (instancetype)initWithPort:(NSInteger)port accountId:(NSString *)accountId name:(NSString *)name {
    self = [super init];
    if (self) {
        _hubPort = port > 0 ? port : 4321;
        _accountId = accountId.length ? [accountId copy] : nil;
        _accountName = name.length ? [name copy] : @"Muse Cloud";
        _popupWindows = [NSMutableArray array];
    }
    return self;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [self setupMenu];
    [self setupWindow];
    NSString *startURL = [NSString stringWithFormat:@"https://%@.%@/", @"muse", @"ai"];
    [self.webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:startURL]]];

    __weak typeof(self) weakSelf = self;
    self.pollTimer = [NSTimer scheduledTimerWithTimeInterval:2.5 repeats:YES block:^(NSTimer *timer) {
        [weakSelf tryCaptureCookiesManual:NO];
    }];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return YES;
}

- (void)setupMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"Muse Login"];
    [appMenu addItemWithTitle:@"Close" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = appMenu;
    [mainMenu addItem:appItem];

    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
    [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;
    [mainMenu addItem:editItem];
    NSApp.mainMenu = mainMenu;
}

- (void)setupWindow {
    NSRect frame = NSMakeRect(0, 0, 920, 740);
    self.window = [[NSWindow alloc]
        initWithContentRect:frame
                  styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                             NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable)
                    backing:NSBackingStoreBuffered
                      defer:NO];
    self.window.title = [NSString stringWithFormat:@"登录 Meta Muse（%@）· 独立无痕会话", self.accountName];
    self.window.delegate = self;
    [self.window center];

    NSView *root = [[NSView alloc] initWithFrame:frame];
    root.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

    CGFloat barH = 48.0;
    NSView *bar = [[NSView alloc] initWithFrame:NSMakeRect(0, frame.size.height - barH, frame.size.width, barH)];
    bar.autoresizingMask = NSViewWidthSizable | NSViewMinYMargin;
    bar.wantsLayer = YES;
    bar.layer.backgroundColor = [[NSColor colorWithSRGBRed:0.96 green:0.97 blue:0.99 alpha:1.0] CGColor];

    self.statusLabel = [NSTextField labelWithString:@"独立无痕登录窗口：可随时登录不同 Muse 账号，互不串号，登录成功后自动导入 Tynk"];
    self.statusLabel.frame = NSMakeRect(16, 14, frame.size.width - 210, 20);
    self.statusLabel.autoresizingMask = NSViewWidthSizable;
    self.statusLabel.font = [NSFont systemFontOfSize:12.5];
    self.statusLabel.textColor = [NSColor colorWithSRGBRed:0.20 green:0.25 blue:0.33 alpha:1.0];
    [bar addSubview:self.statusLabel];

    self.captureButton = [NSButton buttonWithTitle:@"我已登录，立即导入" target:self action:@selector(onManualCapture:)];
    self.captureButton.bezelStyle = NSBezelStyleRounded;
    self.captureButton.keyEquivalent = @"\r";
    self.captureButton.frame = NSMakeRect(frame.size.width - 178, 9, 162, 30);
    self.captureButton.autoresizingMask = NSViewMinXMargin;
    [bar addSubview:self.captureButton];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    // Isolated non-persistent store so every login window starts clean for multi-account sign-in.
    config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    config.preferences.javaScriptCanOpenWindowsAutomatically = YES;

    self.webView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height - barH)
                                      configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.webView.customUserAgent = @"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";

    [root addSubview:self.webView];
    [root addSubview:bar];
    self.window.contentView = root;
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)onManualCapture:(id)sender {
    self.lastCheckedCookie = nil;
    [self tryCaptureCookiesManual:YES];
}

- (void)tryCaptureCookiesManual:(BOOL)manual {
    if (self.checking || self.succeeded) return;
    WKHTTPCookieStore *store = self.webView.configuration.websiteDataStore.httpCookieStore;
    [store getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        NSMutableArray<NSString *> *pairs = [NSMutableArray array];
        NSMutableSet<NSString *> *seen = [NSMutableSet set];
        NSString *targetDomain = [NSString stringWithFormat:@"%@.%@", @"muse", @"ai"];
        for (NSHTTPCookie *c in cookies) {
            NSString *d = c.domain.lowercaseString ?: @"";
            if ([d isEqualToString:targetDomain] || [d hasSuffix:[@"." stringByAppendingString:targetDomain]]) {
                if (c.name.length && c.value.length && ![seen containsObject:c.name]) {
                    [seen addObject:c.name];
                    [pairs addObject:[NSString stringWithFormat:@"%@=%@", c.name, c.value]];
                }
            }
        }
        if (pairs.count == 0) {
            if (manual) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    self.statusLabel.stringValue = @"暂未检测到 Muse 登录 Cookie，请先完成页面登录再点导入。";
                });
            }
            return;
        }
        NSString *cookieHeader = [pairs componentsJoinedByString:@"; "];
        if (!manual && [cookieHeader isEqualToString:self.lastCheckedCookie]) {
            return;
        }
        self.lastCheckedCookie = cookieHeader;
        [self submitCookieToHub:cookieHeader manual:manual];
    }];
}

- (void)submitCookieToHub:(NSString *)cookieHeader manual:(BOOL)manual {
    self.checking = YES;
    if (manual) {
        dispatch_async(dispatch_get_main_queue(), ^{
            self.statusLabel.stringValue = @"正在验证 Muse 登录态并测试 Noise_XX 加密握手…";
            self.captureButton.enabled = NO;
        });
    }

    NSString *urlStr = [NSString stringWithFormat:@"%@://127.0.0.1:%ld/api/muse-cloud/accounts/import-and-test", @"http", (long)self.hubPort];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:urlStr]];
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    req.timeoutInterval = 25.0;
    NSMutableDictionary *payload = [@{
        @"name": self.accountName,
        @"cookieInput": cookieHeader,
    } mutableCopy];
    if (self.accountId.length) {
        payload[@"id"] = self.accountId;
    }
    req.HTTPBody = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];

    NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSHTTPURLResponse *httpResp = [response isKindOfClass:NSHTTPURLResponse.class] ? (NSHTTPURLResponse *)response : nil;
        NSDictionary *json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        BOOL ok = !error && httpResp.statusCode == 200 && [json isKindOfClass:NSDictionary.class] && [json[@"ok"] boolValue];

        dispatch_async(dispatch_get_main_queue(), ^{
            self.checking = NO;
            self.captureButton.enabled = YES;
            if (ok) {
                self.succeeded = YES;
                [self.pollTimer invalidate];
                self.statusLabel.stringValue = @"✅ 登录成功并已通过 Noise_XX 握手！正在自动关闭窗口…";
                self.captureButton.enabled = NO;
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.9 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                    [NSApp terminate:nil];
                });
            } else if (manual) {
                NSString *errMsg = [json isKindOfClass:NSDictionary.class] && [json[@"error"] isKindOfClass:NSString.class]
                    ? json[@"error"]
                    : (error ? error.localizedDescription : @"尚未检测到有效登录态，请先完成登录。");
                self.statusLabel.stringValue = [NSString stringWithFormat:@"未通过：%@", errMsg];
            }
        });
    }];
    [task resume];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    [self tryCaptureCookiesManual:NO];
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = navigationAction.request.URL;
    NSString *scheme = url.scheme.lowercaseString;
    if ([scheme isEqualToString:@"https"] || [scheme isEqualToString:@"about"]) {
        decisionHandler(WKNavigationActionPolicyAllow);
    } else {
        decisionHandler(WKNavigationActionPolicyCancel);
    }
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    NSRect rect = NSMakeRect(0, 0, 560, 680);
    NSWindow *popup = [[NSWindow alloc]
        initWithContentRect:rect
                  styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable)
                    backing:NSBackingStoreBuffered
                      defer:NO];
    popup.title = @"登录授权 · Sign In";
    [popup center];
    WKWebView *child = [[WKWebView alloc] initWithFrame:rect configuration:configuration];
    child.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    child.navigationDelegate = self;
    child.UIDelegate = self;
    child.customUserAgent = self.webView.customUserAgent;
    popup.contentView = child;
    [self.popupWindows addObject:popup];
    [popup makeKeyAndOrderFront:nil];
    return child;
}

- (void)webViewDidClose:(WKWebView *)webView {
    NSWindow *win = webView.window;
    if (win && win != self.window) {
        [win close];
        [self.popupWindows removeObject:win];
    }
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSInteger port = 4321;
        NSString *accountId = nil;
        NSString *name = @"Muse Cloud";
        for (int i = 1; i < argc - 1; i++) {
            if (strcmp(argv[i], "--port") == 0) {
                port = atoi(argv[i + 1]);
            } else if (strcmp(argv[i], "--id") == 0) {
                accountId = [NSString stringWithUTF8String:argv[i + 1]];
            } else if (strcmp(argv[i], "--name") == 0) {
                name = [NSString stringWithUTF8String:argv[i + 1]];
            }
        }
        NSApplication *app = [NSApplication sharedApplication];
        MuseLoginDelegate *delegate = [[MuseLoginDelegate alloc] initWithPort:port accountId:accountId name:name];
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app run];
    }
    return 0;
}
