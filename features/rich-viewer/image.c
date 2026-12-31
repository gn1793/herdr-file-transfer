// Decode a bounded thumbnail without loading the full resolution image into a window.
#include <ImageIO/ImageIO.h>
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
    int limit=argc==2 ? atoi(argv[1]) : 0;
    if (limit<1 || limit>4096) return 1;
    CFMutableDataRef data=CFDataCreateMutable(NULL,0);
    UInt8 buf[65536];
    size_t n;
    while((n=fread(buf,1,sizeof(buf),stdin))) {
        CFDataAppendBytes(data,buf,n);
        if (CFDataGetLength(data)>12582912) return 2;
    }
    CGImageSourceRef src=CGImageSourceCreateWithData(data,NULL);
    if(!src) return 3;
    CFNumberRef num=CFNumberCreate(NULL,kCFNumberIntType,&limit);
    const void *keys[]={kCGImageSourceCreateThumbnailFromImageAlways,kCGImageSourceCreateThumbnailWithTransform,kCGImageSourceThumbnailMaxPixelSize};
    const void *vals[]={kCFBooleanTrue,kCFBooleanTrue,num};
    CFDictionaryRef opts=CFDictionaryCreate(NULL,keys,vals,3,NULL,NULL);
    CGImageRef img=CGImageSourceCreateThumbnailAtIndex(src,0,opts);
    if(!img) return 4;
    CFMutableDataRef dest=CFDataCreateMutable(NULL,0);
    CGImageDestinationRef png=CGImageDestinationCreateWithData(dest,CFSTR("public.png"),1,NULL);
    if (!png) return 5;
    CGImageDestinationAddImage(png,img,NULL);
    if(!CGImageDestinationFinalize(png)) return 6;
    fwrite(CFDataGetBytePtr(dest),1,CFDataGetLength(dest),stdout);
    CFRelease(png); CFRelease(dest); CGImageRelease(img); CFRelease(opts);
    CFRelease(num); CFRelease(src); CFRelease(data);
    return 0;
}
