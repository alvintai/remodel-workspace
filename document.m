#import <AppKit/AppKit.h>
#import <PDFKit/PDFKit.h>
#import <Vision/Vision.h>
#import <CoreML/CoreML.h>
#import <ImageIO/ImageIO.h>

static NSArray<NSString *> *recognize(CGImageRef image) {
    size_t width = CGImageGetWidth(image);
    size_t height = CGImageGetHeight(image);
    CGColorSpaceRef color = CGColorSpaceCreateDeviceRGB();
    CGContextRef context = CGBitmapContextCreate(NULL, width, height, 8, 0, color, kCGImageAlphaNoneSkipLast);
    CGColorSpaceRelease(color);
    if (!context) return @[];
    CGRect bounds = CGRectMake(0, 0, width, height);
    CGContextSetRGBFillColor(context, 1, 1, 1, 1);
    CGContextFillRect(context, bounds);
    CGContextDrawImage(context, bounds, image);
    CGImageRef flattened = CGBitmapContextCreateImage(context);
    CGContextRelease(context);
    if (!flattened) return @[];
    VNRecognizeTextRequest *request = [VNRecognizeTextRequest new];
    request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:flattened options:@{}];
    CGImageRelease(flattened);
    if (@available(macOS 14.0, *)) {
        NSDictionary *devices = [request supportedComputeStageDevicesAndReturnError:nil];
        for (VNComputeStage stage in devices) {
            for (id<MLComputeDeviceProtocol> device in devices[stage]) {
                if ([device isKindOfClass:MLCPUComputeDevice.class]) {
                    [request setComputeDevice:device forComputeStage:stage];
                    break;
                }
            }
        }
    }
    NSError *error;
    if (![handler performRequests:@[request] error:&error]) {
        fprintf(stderr, "Vision OCR error %ld\n", (long)error.code);
        return @[];
    }
    NSMutableArray *lines = [NSMutableArray array];
    for (VNRecognizedTextObservation *result in request.results) {
        NSString *text = [result topCandidates:1].firstObject.string;
        if (text.length) [lines addObject:text];
    }
    return lines;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 3) return 1;
        NSURL *url = [NSURL fileURLWithPath:@(argv[1])];
        NSMutableArray *evidence = [NSMutableArray array];
        if (strcmp(argv[2], "pdf") == 0) {
            PDFDocument *document = [[PDFDocument alloc] initWithURL:url];
            if (!document || document.isLocked || document.pageCount == 0 || document.pageCount > 75) return 1;
            for (NSUInteger index = 0; index < document.pageCount; index++) {
                @autoreleasepool {
                    PDFPage *page = [document pageAtIndex:index];
                    NSString *text = page.string ?: @"";
                    NSArray *lines = [text componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet];
                    if (![text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length) {
                        NSImage *thumbnail = [page thumbnailOfSize:NSMakeSize(1800, 2400) forBox:kPDFDisplayBoxMediaBox];
                        NSRect bounds = NSMakeRect(0, 0, thumbnail.size.width, thumbnail.size.height);
                        CGImageRef image = [thumbnail CGImageForProposedRect:&bounds context:nil hints:nil];
                        if (image) lines = recognize(image);
                    }
                    [lines enumerateObjectsUsingBlock:^(NSString *line, NSUInteger offset, BOOL *stop) {
                        [evidence addObject:@{@"locator": [NSString stringWithFormat:@"Page %lu, line %lu", index + 1, offset + 1], @"text": line}];
                    }];
                }
            }
        } else {
            CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
            if (!source) return 1;
            NSDictionary *options = @{
                (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
                (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
                (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @2400
            };
            CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
            CFRelease(source);
            if (!image) return 1;
            [recognize(image) enumerateObjectsUsingBlock:^(NSString *line, NSUInteger offset, BOOL *stop) {
                [evidence addObject:@{@"locator": [NSString stringWithFormat:@"Image line %lu", offset + 1], @"text": line}];
            }];
            CGImageRelease(image);
        }
        NSData *output = [NSJSONSerialization dataWithJSONObject:evidence options:0 error:nil];
        if (!output) return 1;
        fwrite(output.bytes, 1, output.length, stdout);
        return 0;
    }
}
