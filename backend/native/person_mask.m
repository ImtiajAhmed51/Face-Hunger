#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>

int main(void) {
    @autoreleasepool {
        if (@available(macOS 14.0, *)) {
            NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
            VNGeneratePersonInstanceMaskRequest *request = [VNGeneratePersonInstanceMaskRequest new];
            VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithData:input
                                                                           orientation:kCGImagePropertyOrientationUp
                                                                               options:@{}];
            NSError *error = nil;
            if (![handler performRequests:@[request] error:&error]) {
                fprintf(stderr, "%s\n", error.localizedDescription.UTF8String);
                return 1;
            }
            VNInstanceMaskObservation *observation = request.results.firstObject;
            if (!observation) return 0;
            NSMutableData *labels = nil;
            NSMutableData *best = nil;
            NSMutableArray *alphas = [NSMutableArray array];
            size_t width = 0, height = 0;
            NSIndexSet *instances = observation.allInstances;
            for (NSUInteger index = instances.firstIndex; index != NSNotFound && index < 256;
                 index = [instances indexGreaterThanIndex:index]) {
                CVPixelBufferRef mask = [observation generateScaledMaskForImageForInstances:[NSIndexSet indexSetWithIndex:index]
                                                                         fromRequestHandler:handler error:NULL];
                if (!mask) continue;
                if (CVPixelBufferGetPixelFormatType(mask) != kCVPixelFormatType_OneComponent32Float ||
                    CVPixelBufferLockBaseAddress(mask, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) {
                    CVPixelBufferRelease(mask);
                    continue;
                }
                size_t w = CVPixelBufferGetWidth(mask), h = CVPixelBufferGetHeight(mask);
                size_t stride = CVPixelBufferGetBytesPerRow(mask);
                const uint8_t *base = CVPixelBufferGetBaseAddress(mask);
                if (!labels) {
                    width = w;
                    height = h;
                    labels = [NSMutableData dataWithLength:w * h];
                    best = [NSMutableData dataWithLength:w * h * sizeof(float)];
                }
                if (base && w == width && h == height) {
                    uint8_t *out = labels.mutableBytes;
                    float *top = best.mutableBytes;
                    NSMutableData *alpha = [NSMutableData dataWithLength:w * h];
                    uint8_t *aout = alpha.mutableBytes;
                    BOOL any = NO;
                    for (size_t y = 0; y < height; y++) {
                        const float *row = (const float *)(base + y * stride);
                        for (size_t x = 0; x < width; x++) {
                            float v = row[x];
                            if (!(v > 0.004f)) continue;
                            if (v > 1.0f) v = 1.0f;
                            size_t idx = y * width + x;
                            uint8_t q = (uint8_t)(v * 255.0f + 0.5f);
                            if (q) {
                                aout[idx] = q;
                                any = YES;
                            }
                            if (v >= 0.5f && v >= top[idx]) {
                                out[idx] = (uint8_t)index;
                                top[idx] = v;
                            }
                        }
                    }
                    if (any) {
                        [alphas addObject:@{@"id": @(index),
                                            @"alpha": [alpha base64EncodedStringWithOptions:0]}];
                    }
                }
                CVPixelBufferUnlockBaseAddress(mask, kCVPixelBufferLock_ReadOnly);
                CVPixelBufferRelease(mask);
            }
            if (!labels.length) return 0;
            NSDictionary *result = @{@"width": @(width), @"height": @(height),
                                     @"labels": [labels base64EncodedStringWithOptions:0],
                                     @"alphas": alphas};
            NSData *json = [NSJSONSerialization dataWithJSONObject:result options:0 error:NULL];
            if (!json) return 1;
            [[NSFileHandle fileHandleWithStandardOutput] writeData:json];
            return 0;
        }
        return 1;
    }
}
