#pragma once
#include "replay_profile.h"
#define REPLAY_CAPTURE_MAX (4U * 1024U * 1024U)
#define REPLAY_CONNECTION_MAX 50
typedef struct { char mac[18]; uint32_t frame, iface; uint16_t handle; } ReplayConnection;
/* Offline conversion only: these functions never access the radio. */
int replay_capture_list(const uint8_t *data, size_t size,
                        ReplayConnection rows[REPLAY_CONNECTION_MAX], char error[128]);
cJSON *replay_capture_profile(const uint8_t *data, size_t size,
                             const ReplayConnection *connection, const char *name,
                             char error[128]);
