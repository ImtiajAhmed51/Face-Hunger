#import <Foundation/Foundation.h>
#import <Vision/Vision.h>

int main(void) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
            if (!input.length) return 0;
            VNRecognizeTextRequest *request = [VNRecognizeTextRequest new];
            request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
            request.usesLanguageCorrection = YES;
            if (@available(macOS 13.0, *)) {
                request.automaticallyDetectsLanguage = YES;
            }
            VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithData:input
                                                                             orientation:kCGImagePropertyOrientationUp
                                                                                 options:@{}];
            NSError *error = nil;
            if (![handler performRequests:@[request] error:&error]) {
                fprintf(stderr, "%s\n", error.localizedDescription.UTF8String);
                return 1;
            }
            NSMutableArray<NSString *> *lines = [NSMutableArray array];
            for (VNRecognizedTextObservation *obs in request.results) {
                VNRecognizedText *top = [obs topCandidates:1].firstObject;
                if (top && top.confidence >= 0.32f && top.string.length > 0) {
                    [lines addObject:top.string];
                }
            }
            NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"lines": lines} options:0 error:NULL];
            if (!json) return 1;
            [[NSFileHandle fileHandleWithStandardOutput] writeData:json];
            return 0;
        }
        return 1;
    }
}
