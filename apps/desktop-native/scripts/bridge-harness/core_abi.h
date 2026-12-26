// Stand-in for the header build-core.mjs generates, so the shell compiles without scriptc.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef void (*core_panic_sink_t)(void *, const uint8_t *, size_t, uint64_t);

static inline uint32_t core_abi_version(void) { return 1; }
static inline uint64_t core_build_id(void) { return 1; }
static inline void core_set_panic_sink(core_panic_sink_t sink, void *context) {}
static inline void core_init(void) {}
static inline void core_collect(void) {}
static inline void core_reset_results(void) {}
static inline void core_dispatch_json(const uint8_t *action, size_t actionLen, const uint8_t **out, size_t *outLen) {
  *out = (const uint8_t *)"{}";
  *outLen = 2;
}
static inline void core_build_backend_bootstrap_json(
    double port, const uint8_t *home, size_t homeLen, const uint8_t *host, size_t hostLen,
    const uint8_t *token, size_t tokenLen, const uint8_t *extra, size_t extraLen, bool tailscale,
    double tailscalePort, const uint8_t **out, size_t *outLen) {
  *out = (const uint8_t *)"{}";
  *outLen = 2;
}
static inline void core_normalize_preview_url(const uint8_t *url, size_t urlLen, const uint8_t **out, size_t *outLen) {
  *out = url;
  *outLen = urlLen;
}
