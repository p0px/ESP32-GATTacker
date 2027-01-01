#pragma once
#include <stddef.h>
#include <stdint.h>
/* Returns AD type 9 (complete), 8 (short), or 0. Each payload has its own bounds. */
unsigned ble_advertised_name(const uint8_t *data, size_t advertising, size_t response,
                            char *name, size_t capacity);
