// Single-purpose MathJax worker. One JSON string per line, one SVG (or blank) back.
#include <JavaScriptCore/JavaScript.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <unistd.h>
#ifdef HRV_RSVG
#include <librsvg/rsvg.h>
static cairo_status_t collect(void *out, const unsigned char *ptr, unsigned int n) {
    g_byte_array_append((GByteArray *)out,ptr,n);
    return CAIRO_STATUS_SUCCESS;
}
static void raster(const char *xml) {
    RsvgHandle *doc=rsvg_handle_new_from_data((const guint8 *)xml,strlen(xml),NULL);
    double w=0,h=0;
    GByteArray *png=g_byte_array_new();
    if (doc && rsvg_handle_get_intrinsic_size_in_pixels(doc,&w,&h) && w>0 && h>0 && w*h<6100000) {
        RsvgRectangle rect={0,0,w,h};
        cairo_surface_t *s=cairo_image_surface_create(CAIRO_FORMAT_ARGB32,(int)w,(int)h);
        cairo_t *cr=cairo_create(s);
        cairo_set_antialias(cr,CAIRO_ANTIALIAS_BEST);
        if (rsvg_handle_render_document(doc,cr,&rect,NULL))
            cairo_surface_write_to_png_stream(s,collect,png);
        cairo_destroy(cr);
        cairo_surface_destroy(s);
    }
    if(doc) g_object_unref(doc);
    printf("%u\n",png->len);
    if (png->len) fwrite(png->data,1,png->len,stdout);
    fflush(stdout);
    g_byte_array_free(png,TRUE);
}
#endif
static JSGlobalContextRef ctx;
static JSValueRef evaluate(const char *source) {
    JSStringRef script = JSStringCreateWithUTF8CString(source);
    JSValueRef error = NULL;
    JSValueRef result = JSEvaluateScript(ctx, script, NULL, NULL, 1, &error);
    JSStringRelease(script);
    if (error) {
        JSStringRef msg = JSValueToStringCopy(ctx,error,NULL);
        char buf[300];
        JSStringGetUTF8CString(msg,buf,sizeof buf);
        fprintf(stderr, "%s\n", buf);
        JSStringRelease(msg);
        return NULL;
    }
    return result;
}
int main(int argc, char **argv) {
    if (argc<3) return 1;
    ctx = JSGlobalContextCreate(NULL);
    char *bundle = calloc(1, 4000000);
    if (!bundle) return 2;
    size_t n=0;
    for(int i=1;i<argc;i++) {
        FILE *f = fopen(argv[i],"rb");
        if (!f) return 2;
        n += fread(bundle+n,1,3999990-n,f);
        if (!feof(f) || n>=3999990) return 2;
        fclose(f);
        bundle[n++]=';'; bundle[n++]='\n';
    }
    if (!evaluate(bundle)) return 3;
    free(bundle);
    JSValueRef fn=evaluate("render");
    if (!fn || !JSValueIsObject(ctx, fn)) return 4;
    JSObjectRef render=JSValueToObject(ctx,fn,NULL);
    JSValueProtect(ctx,render);
    char *line=NULL;
    size_t cap=0;
    int count=0;
    while(getline(&line,&cap,stdin)>0) {
        if (line[0]=='<') {
#ifdef HRV_RSVG
            alarm(3);
            raster(line);
            alarm(0);
#else
            puts("0"); fflush(stdout);
#endif
            continue;
        }
        JSStringRef s=JSStringCreateWithUTF8CString(line);
        JSValueRef tex=JSValueMakeFromJSONString(ctx,s);
        JSStringRelease(s);
        JSValueRef error=NULL, val=NULL;
        alarm(3);
        if(tex && JSValueIsString(ctx,tex))
            val=JSObjectCallAsFunction(ctx,render,NULL,1,&tex,&error);
        if (!error && val && JSValueIsString(ctx,val)) {
            JSStringRef out=JSValueToStringCopy(ctx,val,NULL);
            size_t z=JSStringGetMaximumUTF8CStringSize(out);
            char *p=malloc(z);
            if(p){ JSStringGetUTF8CString(out,p,z); fputs(p,stdout); free(p); }
            JSStringRelease(out);
        }
        if (++count%16==0) JSGarbageCollect(ctx);
        alarm(0); putchar('\n'); fflush(stdout);
    }
    free(line);
    JSGlobalContextRelease(ctx);
    return 0;
}
