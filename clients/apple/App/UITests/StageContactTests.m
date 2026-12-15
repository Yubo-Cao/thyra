#import <XCTest/XCTest.h>
#import <UIKit/UIKit.h>

// XCTest's public pinch API always uses two fingers. Keep the runner's
// multi-path event API confined to the simulator test bundle.
@interface XCPointerEventPath : NSObject
- (instancetype)initForTouchAtPoint:(CGPoint)point offset:(NSTimeInterval)offset;
- (void)moveToPoint:(CGPoint)point atOffset:(NSTimeInterval)offset;
- (void)liftUpAtOffset:(NSTimeInterval)offset;
@end

@interface XCSynthesizedEventRecord : NSObject
- (instancetype)initWithName:(NSString *)name interfaceOrientation:(UIInterfaceOrientation)orientation;
- (void)addPointerEventPath:(XCPointerEventPath *)path;
- (BOOL)synthesizeWithError:(NSError **)error;
@end

@interface StageContactTests : XCTestCase
@end

@implementation StageContactTests
- (void)testThreeFingerPinchHome {
    self.continueAfterFailure = NO;
    XCUIDevice.sharedDevice.orientation = UIDeviceOrientationPortrait;
    XCUIApplication *app = [XCUIApplication new];
    // No --navigation-test. All three contacts must reach NavigationGesture.
    app.launchArguments = @[@"--fake-sessions", @"--stage-test", @"down", @"--software-keyboard",
                            @"--settings-json", @"{\"servers\":[{\"name\":\"Studio\",\"origin\":\"https://example.invalid\"}]}"];
    [app launch];
    XCUIElementQuery *elements = [app descendantsMatchingType:XCUIElementTypeAny];
    XCTAssertTrue([elements[@"pane.active"] waitForExistenceWithTimeout:20]);
    CGRect frame = elements[@"terminal.surface"].frame;
    CGPoint center = CGPointMake(CGRectGetMidX(frame), CGRectGetMidY(frame));
    CGFloat radius = MIN(frame.size.width, frame.size.height) * 0.35;
    XCSynthesizedEventRecord *pinch = [[XCSynthesizedEventRecord alloc]
        initWithName:@"Three finger pinch" interfaceOrientation:UIInterfaceOrientationPortrait];
    for (int i = 0; i < 3; ++i) {
        CGFloat angle = (i * 2.0 / 3.0 - 0.5) * M_PI;
        CGPoint (^point)(CGFloat) = ^(CGFloat scale) {
            return CGPointMake(center.x + radius * scale * cos(angle), center.y + radius * scale * sin(angle));
        };
        XCPointerEventPath *finger = [[XCPointerEventPath alloc] initForTouchAtPoint:point(1) offset:0];
        [finger moveToPoint:point(1) atOffset:0.08];
        [finger moveToPoint:point(0.18) atOffset:0.48];
        [finger liftUpAtOffset:0.52];
        [pinch addPointerEventPath:finger];
    }
    NSError *error = nil;
    XCTAssertTrue([pinch synthesizeWithError:&error], @"%@", error);
    XCTAssertTrue([app.buttons[@"home.atlas"] waitForExistenceWithTimeout:6]);
    XCTAssertFalse(elements[@"pane.active"].exists);
}
@end
