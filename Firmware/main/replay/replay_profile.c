#include "replay_profile.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

static const char *string(const cJSON *j) { return cJSON_IsString(j) ? j->valuestring : NULL; }
static bool keys(const cJSON *j, const char *allowed) {
  if (!cJSON_IsObject(j)) return false;
  for (const cJSON *a = j->child; a; a = a->next) {
    char key[80];
    if (!a->string || strlen(a->string) > 70) return false;
    snprintf(key, sizeof(key), "|%s|", a->string);
    if (!strstr(allowed, key)) return false;
    for (const cJSON *b = a->next; b; b = b->next)
      if (!strcmp(a->string, b->string)) return false;
  }
  return true;
}
static int hex(char c) {
  return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}
static bool uuid(const cJSON *j, char out[37]) {
  const char *s = string(j);
  if (!s) return false;
  size_t n = strlen(s);
  if (n != 4 && n != 8 && n != 36) return false;
  for (size_t i = 0; i < n; i++) {
    bool dash = n == 36 && (i == 8 || i == 13 || i == 18 || i == 23);
    if (dash ? s[i] != '-' : hex(s[i]) < 0) return false;
  }
  memcpy(out, s, n + 1);
  return true;
}
bool replay_request_id(const char *s) {
  if (!s || !*s || strlen(s) > 48) return false;
  for (; *s; s++) if (!((*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z') ||
      (*s >= '0' && *s <= '9') || *s == '_' || *s == '-')) return false;
  return true;
}
bool replay_json_safe(const char *s, size_t n) {
  if (!s || !n || memchr(s, 0, n)) return false;
  unsigned depth = 0;
  bool quote = false, escape = false;
  for (size_t i = 0; i < n; i++) {
    char c = s[i];
    if (escape) { escape = false; continue; }
    if (quote && c == '\\') {
      if (i + 5 < n && !memcmp(s + i + 1, "u0000", 5)) return false;
      escape = true; continue;
    }
    if (c == '"') quote = !quote;
    if (!quote && (c == '{' || c == '[') && ++depth > 8) return false;
    if (!quote && (c == '}' || c == ']')) { if (!depth) return false; --depth; }
  }
  return !quote && !depth;
}
ReplayProfile *replay_profile_parse(const cJSON *j, char error[128]) {
  #define BAD(message) do { snprintf(error, 128, "%s", message); free(p); return NULL; } while (0)
  ReplayProfile *p = NULL;
  if (!keys(j, "|version||name||target||setup||steps|")) BAD("Invalid profile fields");
  const cJSON *v = cJSON_GetObjectItemCaseSensitive(j, "version");
  const char *name = string(cJSON_GetObjectItemCaseSensitive(j, "name"));
  if (!cJSON_IsNumber(v) || v->valuedouble != 1) BAD("Unsupported replay file version");
  if (!name || !*name || strlen(name) > 63) BAD("Action name must be 1..63 UTF-8 bytes");
  for (const char *s = name; *s; s++) if ((unsigned char)*s < 32) BAD("Invalid action name");
  const cJSON *target = cJSON_GetObjectItemCaseSensitive(j, "target");
  if (target) {
    if (!keys(target, "|name||mac|")) BAD("Invalid target metadata");
    const cJSON *tn = cJSON_GetObjectItemCaseSensitive(target, "name");
    const cJSON *tm = cJSON_GetObjectItemCaseSensitive(target, "mac");
    if (tn && (!string(tn) || strlen(string(tn)) > 63)) BAD("Invalid target name");
    if (tm) {
      const char *s = string(tm);
      if (!s || strlen(s) != 17) BAD("Invalid target address");
      for (unsigned i = 0; i < 17; i++) {
        char c = s[i] >= 'A' && s[i] <= 'F' ? s[i] + 32 : s[i];
        if (i % 3 == 2 ? c != ':' : hex(c) < 0) BAD("Invalid target address");
      }
    }
  }
  const cJSON *setup = cJSON_GetObjectItemCaseSensitive(j, "setup");
  const cJSON *steps = cJSON_GetObjectItemCaseSensitive(j, "steps");
  if (!cJSON_IsArray(setup) || !cJSON_IsArray(steps)) BAD("Expected setup and steps arrays");
  unsigned ns = cJSON_GetArraySize(setup), na = cJSON_GetArraySize(steps);
  if (!na || ns + na > REPLAY_STEP_MAX) BAD("Expected 1..64 total steps and at least one action step");
  p = calloc(1, sizeof(*p) + (ns + na) * sizeof(ReplayStep));
  if (!p) BAD("Out of memory");
  strcpy(p->name, name); p->setup_count = ns; p->count = ns + na;
  for (unsigned i = 0; i < p->count; i++) {
    const cJSON *s = cJSON_GetArrayItem(i < ns ? setup : steps, i < ns ? i : i - ns);
    if (!keys(s, "|op||service||characteristic||descriptor||mode||value||ms|")) BAD("Invalid step fields");
    ReplayStep *t = &p->steps[i];
    const char *op = string(cJSON_GetObjectItemCaseSensitive(s, "op"));
    if (!op) BAD("Missing step operation");
    if (!strcmp(op, "subscribe")) t->op = ReplaySubscribe;
    else if (!strcmp(op, "read")) t->op = ReplayRead;
    else if (!strcmp(op, "write")) t->op = ReplayWrite;
    else if (!strcmp(op, "expect")) t->op = ReplayExpect;
    else if (!strcmp(op, "delay")) t->op = ReplayDelay;
    else BAD("Unsupported step operation");
    const cJSON *ms = cJSON_GetObjectItemCaseSensitive(s, "ms");
    t->ms = 5000;
    if (ms) {
      if (!cJSON_IsNumber(ms) || !isfinite(ms->valuedouble) || ms->valuedouble < 1 ||
          ms->valuedouble > 30000 || floor(ms->valuedouble) != ms->valuedouble) BAD("Step timeout must be 1..30000 ms");
      t->ms = ms->valueint;
    }
    if (t->op == ReplayDelay) {
      if (!ms || !keys(s, "|op||ms|")) BAD("Delay requires only op and ms");
      continue;
    }
    if (!uuid(cJSON_GetObjectItemCaseSensitive(s, "service"), t->service) ||
        !uuid(cJSON_GetObjectItemCaseSensitive(s, "characteristic"), t->characteristic)) BAD("Invalid UUID selector");
    const cJSON *desc = cJSON_GetObjectItemCaseSensitive(s, "descriptor");
    if (desc && ((t->op != ReplayRead && t->op != ReplayWrite) || !uuid(desc, t->descriptor))) BAD("Invalid descriptor selector");
    if (desc && (!strcmp(t->descriptor, "2902") || !strcmp(t->descriptor, "00002902") ||
        !strcmp(t->descriptor, "00002902-0000-1000-8000-00805f9b34fb"))) BAD("Use subscribe for CCCD setup");
    const cJSON *modej = cJSON_GetObjectItemCaseSensitive(s, "mode");
    const char *mode = string(modej);
    if (t->op == ReplaySubscribe || t->op == ReplayExpect) {
      if (!mode) BAD("Notification mode is required");
      t->mode = !strcmp(mode, "notify") ? 1 : !strcmp(mode, "indicate") ? 2 :
          t->op == ReplaySubscribe && !strcmp(mode, "both") ? 3 : 0;
    } else if (t->op == ReplayWrite) {
      t->mode = mode && !strcmp(mode, "request") ? 1 : mode && !strcmp(mode, "command") ? 2 : 0;
      if (desc && t->mode != 1) BAD("Descriptor writes require a response");
    } else if (modej) BAD("Read does not accept mode");
    if (t->op != ReplayRead && !t->mode) BAD("Invalid operation mode");
    const cJSON *value = cJSON_GetObjectItemCaseSensitive(s, "value");
    if (value) {
      const char *h = string(value);
      if (t->op == ReplaySubscribe || !h || strlen(h) % 2 || strlen(h) > REPLAY_VALUE_MAX * 2) BAD("Invalid value");
      t->has_value = true; t->length = strlen(h) / 2;
      for (unsigned k = 0; k < t->length; k++) {
        int a = hex(h[k * 2]), b = hex(h[k * 2 + 1]);
        if (a < 0 || b < 0) BAD("Value must be lowercase hexadecimal");
        t->value[k] = (a << 4) | b;
      }
    } else if (t->op == ReplayWrite) BAD("Write value is required");
  }
  bool application = false;
  uint32_t wait_ms = 0;
  for (unsigned i = 0; i < p->count; i++) {
    const ReplayStep *s = &p->steps[i];
    if (i >= ns && (s->op == ReplayRead || s->op == ReplayWrite)) application = true;
    if (s->op == ReplayDelay || s->op == ReplayExpect) wait_ms += s->ms;
    if (s->op == ReplayExpect) {
      unsigned mode = 0;
      for (unsigned k = 0; k < i; k++) if (p->steps[k].op == ReplaySubscribe &&
          !strcmp(s->service, p->steps[k].service) && !strcmp(s->characteristic, p->steps[k].characteristic))
        mode = p->steps[k].mode;
      if (!(mode & s->mode)) BAD("Expected update has no matching earlier subscription");
    }
  }
  if (!application) BAD("Include at least one application read or write");
  if (wait_ms > 120000) BAD("Sequence waits exceed 120 seconds");
  error[0] = 0;
  return p;
  #undef BAD
}
