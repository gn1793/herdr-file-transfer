// ImageIO thumbnails and a single CoreGraphics PDF page. No file names,
// windows, or output documents. Local PDFs use seekable stdin, not a copy.
#include <ImageIO/ImageIO.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static CFDataRef read_stream(size_t limit) {
    CFMutableDataRef data = CFDataCreateMutable(NULL, 0);
    if (!data) return NULL;
    UInt8 buf[65536];
    size_t n;
    while ((n = fread(buf, 1, sizeof buf, stdin))) {
        if ((size_t)CFDataGetLength(data) + n > limit) {
            CFRelease(data);
            return NULL;
        }
        CFDataAppendBytes(data, buf, n);
    }
    return data;
}

static size_t fetch(void *info, void *buf, off_t offset, size_t length) {
    (void)info;
    ssize_t n = pread(STDIN_FILENO, buf, length, offset);
    return n > 0 ? (size_t)n : 0;
}

static CGPDFDocumentRef open_pdf(void) {
    struct stat st;
    CGDataProviderRef provider;
    if (!fstat(STDIN_FILENO, &st) && S_ISREG(st.st_mode)) {
        if (st.st_size <= 0 || st.st_size > (128 << 20)) return NULL;
        CGDataProviderDirectCallbacks direct = {0, NULL, NULL, fetch, NULL};
        provider = CGDataProviderCreateDirect(NULL, st.st_size, &direct);
    } else {
        CFDataRef data = read_stream(32 << 20);
        if (!data) return NULL;
        provider = CGDataProviderCreateWithCFData(data);
        CFRelease(data);
    }
    if (!provider) return NULL;
    CGPDFDocumentRef pdf = CGPDFDocumentCreateWithProvider(provider);
    CGDataProviderRelease(provider);
    if (pdf && !CGPDFDocumentIsUnlocked(pdf)) {
        CGPDFDocumentRelease(pdf);
        return NULL;
    }
    return pdf;
}

static CGImageRef thumbnail(int limit) {
    CFDataRef data = read_stream(12 << 20);
    if (!data) return NULL;
    CGImageSourceRef src = CGImageSourceCreateWithData(data, NULL);
    CFRelease(data);
    if (!src) return NULL;
    CFNumberRef num = CFNumberCreate(NULL, kCFNumberIntType, &limit);
    const void *keys[] = {kCGImageSourceCreateThumbnailFromImageAlways,
        kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize};
    const void *vals[] = {kCFBooleanTrue, kCFBooleanTrue, num};
    CFDictionaryRef opts = CFDictionaryCreate(NULL, keys, vals, 3, NULL, NULL);
    CGImageRef image = CGImageSourceCreateThumbnailAtIndex(src, 0, opts);
    CFRelease(opts);
    CFRelease(num);
    CFRelease(src);
    return image;
}

static int write_png(CGImageRef img) {
    CFMutableDataRef out = CFDataCreateMutable(NULL, 0);
    CGImageDestinationRef png = CGImageDestinationCreateWithData(out, CFSTR("public.png"), 1, NULL);
    int ok = 0;
    if (png) {
        CGImageDestinationAddImage(png, img, NULL);
        if (CGImageDestinationFinalize(png)) {
            size_t n = CFDataGetLength(out);
            ok = n <= (32 << 20) && fwrite(CFDataGetBytePtr(out), 1, n, stdout) == n;
        }
        CFRelease(png);
    }
    CFRelease(out);
    return ok ? 0 : 5;
}

static int viewport(CGImageRef img, CGPDFPageRef page, int width, int height,
                    double zoom, double pan_x, double pan_y, int fit_width) {
    double w, h;
    if (img) {
        w = CGImageGetWidth(img);
        h = CGImageGetHeight(img);
    } else {
        CGRect box = CGPDFPageGetBoxRect(page, kCGPDFCropBox);
        int rotated = CGPDFPageGetRotationAngle(page) % 180;
        w = rotated ? box.size.height : box.size.width;
        h = rotated ? box.size.width : box.size.height;
    }
    if (!(w > 0 && h > 0 && isfinite(w) && isfinite(h))) return 4;
    double scale = zoom * (fit_width ? width / w : fmin(width / w, height / h));
    double dw = w * scale, dh = h * scale;
    if (!(dw > 0 && dh > 0 && isfinite(dw) && isfinite(dh))) return 4;
    // Crop the drawing, not a full-size bitmap. Memory stays bounded at high zoom.
    width = (int)fmin(width, ceil(dw));
    height = (int)fmin(height, ceil(dh));
    CGRect target = CGRectMake((width - dw) * (1 + pan_x) / 2,
                               (height - dh) * (1 - pan_y) / 2, dw, dh);
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(NULL, width, height, 8, 0, rgb,
                                             kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(rgb);
    if (!ctx) return 4;
    CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
    CGContextSetShouldAntialias(ctx, true);
    if (img) {
        CGContextDrawImage(ctx, target, img);
    } else {
        CGContextSetRGBFillColor(ctx, 1, 1, 1, 1);
        CGContextFillRect(ctx, CGRectMake(0, 0, width, height));
        CGContextConcatCTM(ctx, CGPDFPageGetDrawingTransform(page, kCGPDFCropBox, target, 0, true));
        CGContextDrawPDFPage(ctx, page);
    }
    CGImageRef result = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (!result) return 4;
    int status = write_png(result);
    CGImageRelease(result);
    return status;
}

int main(int argc, char **argv) {
    // Preserve the original inline image interface.
    if (argc == 2 && !strcmp(argv[1], "pdf-count")) {
        CGPDFDocumentRef pdf = open_pdf();
        if (!pdf) return 2;
        printf("%zu\n", CGPDFDocumentGetNumberOfPages(pdf));
        CGPDFDocumentRelease(pdf);
        return 0;
    }
    if (argc == 2) {
        int limit = atoi(argv[1]);
        if (limit < 1 || limit > 4096) return 1;
        CGImageRef img = thumbnail(limit);
        if (!img) return 3;
        int status = write_png(img);
        CGImageRelease(img);
        return status;
    }
    if (argc != 8) return 1;
    int index = atoi(argv[2]), width = atoi(argv[3]), height = atoi(argv[4]);
    double zoom = atof(argv[5]), x = atof(argv[6]), y = atof(argv[7]);
    if (width < 1 || height < 1 || width > 4096 || height > 4096 ||
        width * height > 6000000 || !(zoom >= 0.1 && zoom <= 16) ||
        !(fabs(x) <= 1 && fabs(y) <= 1)) return 1;
    int fit_width = !strcmp(argv[1], "pdf-width");
    if (fit_width || !strcmp(argv[1], "pdf")) {
        CGPDFDocumentRef pdf = open_pdf();
        if (!pdf) return 2;
        CGPDFPageRef page = index > 0 ? CGPDFDocumentGetPage(pdf, index) : NULL;
        int status = page ? viewport(NULL, page, width, height, zoom, x, y, fit_width) : 4;
        CGPDFDocumentRelease(pdf);
        return status;
    }
    if (strcmp(argv[1], "image")) return 1;
    int limit = (int)fmin(4096, ceil(zoom * fmax(width, height)));
    CGImageRef img = thumbnail(limit);
    if (!img) return 3;
    int status = viewport(img, NULL, width, height, zoom, x, y, 0);
    CGImageRelease(img);
    return status;
}
