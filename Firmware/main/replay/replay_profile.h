#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"

#define REPLAY_FILE_MAX 16384
#define REPLAY_STEP_MAX 64
#define REPLAY_VALUE_MAX 244
typedef enum { ReplaySubscribe, ReplayRead, ReplayWrite, ReplayExpect, ReplayDelay } ReplayOp;
typedef struct {
  ReplayOp op;
  char service[37], characteristic[37], descriptor[37];
  uint8_t mode; /* subscribe: CCCD bits; write: 1=request 2=command; expect: 1=notify 2=indicate */
  bool has_value;
  uint16_t length;
  uint32_t ms;
  uint8_t value[REPLAY_VALUE_MAX];
} ReplayStep;
typedef struct {
  char name[64];
  unsigned setup_count, count;
  ReplayStep steps[];
} ReplayProfile;
bool replay_json_safe(const char *text, size_t size);
ReplayProfile *replay_profile_parse(const cJSON *json, char error[128]);
bool replay_request_id(const char *text);
