/* The visualizer only calls the Gene reader; it never evaluates input. */
#include "gene/vm.h"
#include <stdlib.h>

#define SOURCE_LIMIT (1024u * 1024u)

static void json_string(const char *s, size_t n) {
    putchar('"');
    for (size_t i = 0; i < n; ++i) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') printf("\\%c", c);
        else if (c < 32) printf("\\u%04x", (unsigned)c);
        else putchar(c);
    }
    putchar('"');
}

static const char *kind(GeneVal value) {
    if (gh_is_int_like(value)) return "Int";
    if (gh_is_float(value)) return "Float";
    if (gh_is_bool(value)) return "Bool";
    if (gh_is_nil(value)) return "Nil";
    if (gh_is_kind(value, GH_OBJ_NODE)) return "Node";
    if (gh_is_kind(value, GH_OBJ_LIST)) return "List";
    if (gh_is_kind(value, GH_OBJ_MAP)) return "Map";
    if (gh_is_kind(value, GH_OBJ_HASHMAP)) return "HashMap";
    if (gh_is_kind(value, GH_OBJ_STR)) return "String";
    if (gh_is_kind(value, GH_OBJ_SYM)) return "Symbol";
    if (gh_is_kind(value, GH_OBJ_BYTES)) return "Bytes";
    if (gh_is_kind(value, GH_OBJ_REGEX)) return "Regex";
    if (gh_is_kind(value, GH_OBJ_DATE)) return "Date";
    if (gh_is_kind(value, GH_OBJ_TIME)) return "Time";
    if (gh_is_kind(value, GH_OBJ_DATETIME)) return "DateTime";
    return "Literal";
}

static void emit(void *user, int32_t depth, size_t start, size_t end,
                 GeneVal form, GeneVal key, char marker, size_t key_start) {
    bool *first = user;
    if (!*first) putchar(',');
    *first = false;
    printf("{\"depth\":%d,\"start\":%zu,\"end\":%zu,\"kind\":\"%s\"", depth, start, end, kind(form));
    if (marker) {
        size_t n = 0;
        const char *s = gh_cstr(key, &n);
        printf(",\"marker\":\"%c\",\"keyStart\":%zu,\"property\":", marker, key_start);
        json_string(s, n);
    }
    putchar('}');
}

int main(void) {
    char *source = malloc(SOURCE_LIMIT + 1);
    if (!source) return 2;
    size_t length = fread(source, 1, SOURCE_LIMIT + 1, stdin);
    if (ferror(stdin) || length > SOURCE_LIMIT) { free(source); return 2; }
    source[length] = '\0';
    GeneHostApi caps = { .stderr_fp = stderr, .max_heap_bytes = 128u * 1024u * 1024u };
    GeneCtx *ctx = gh_ctx_new(&caps, 0, NULL);
    bool first = true;
    GhReadOptions opts = { .max_depth = 128, .on_span = emit, .span_user = &first };
    putchar('[');
    GeneVal result = gh_read_with(ctx, gh_sv(source, length), "<document>", &opts);
    puts("]");
    if (result == GENE_UNWIND) gh_report_unwind(ctx);
    gh_ctx_destroy(ctx);
    free(source);
    return result == GENE_UNWIND ? 1 : ferror(stdout) ? 2 : 0;
}
