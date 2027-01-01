"""Prepared UART profiles survive idle time; unfinished uploads still expire."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from test_replay_capture import pcapng, example

ROOT=Path(__file__).resolve().parents[1]
IDF=Path(os.environ.get('IDF_PATH','/opt/esp/idf'))

@unittest.skipUnless(shutil.which('cc') and (IDF/'components/json/cJSON/cJSON.c').exists(),
                     'requires host C compiler and IDF cJSON')
class ReplayWireTest(unittest.TestCase):
    def test_idle_profiles_and_abandoned_uploads(self):
        host=r'''
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wire.h"
#include "replay.h"
#include "capture_codec.h"
typedef unsigned TickType_t;
#define pdMS_TO_TICKS(x) (x)
#define MALLOC_CAP_SPIRAM 0
#define MALLOC_CAP_8BIT 0
static unsigned tick, runs;
static char reply[160];
static TickType_t xTaskGetTickCount(void) {return tick;}
static void *heap_caps_malloc(size_t n,unsigned flags) {(void)flags;return malloc(n);}
static bool uart_emit_wait(WireKind kind,uint16_t id,const char *line,unsigned timeout) {
  (void)id;(void)timeout;if(kind==WireReply)snprintf(reply,sizeof(reply),"%s",line);return true;
}
static void uart_bridge_event(const char *line) {(void)line;}
cJSON *replay_status(void) {
  return cJSON_Parse("{\"boot_id\":1,\"state\":\"idle\",\"owner\":\"\",\"request_id\":\"\",\"mac\":\"\",\"connected\":false,\"step\":0,\"total\":0,\"error\":null}");
}
bool replay_run(const char *owner,const char *id,const char *mac,const cJSON *profile,char error[128]) {
  (void)owner;(void)id;(void)mac;ReplayProfile *p=replay_profile_parse(profile,error);assert(p);free(p);runs++;return true;
}
bool replay_cancel(const char *owner,const char *id,char error[128]) {(void)owner;(void)id;(void)error;return true;}
bool replay_disconnect(const char *owner,const char *id,char error[128]) {(void)owner;(void)id;(void)error;return true;}
#include "replay_wire.c"
static void command(const char *text,bool accepted) {
  char line[1200];strcpy(line,text);char *fields[5];size_t count=wire_fields(line,fields,5);
  assert(replay_wire_command(1,fields,count));assert((!strncmp(reply,"ok\t",3))==accepted);
}
int main(int argc,char **argv) {
  assert(argc==2);FILE *file=fopen(argv[1],"rb");assert(file);fseek(file,0,SEEK_END);long size=ftell(file);rewind(file);
  unsigned char data[4096];assert(size>0&&size<(long)sizeof(data));assert(fread(data,1,size,file)==(size_t)size);fclose(file);
  char line[1200],encoded[513];
  snprintf(line,sizeof(line),"replay_capture_begin\tcapture\t%ld\tVGVzdA==",size);command(line,true);
  for(unsigned offset=0;offset<(unsigned)size;) {
    unsigned n=(unsigned)size-offset;if(n>384)n=384;
    capture_base64(data+offset,n,encoded,sizeof(encoded));
    snprintf(line,sizeof(line),"replay_upload_chunk\tcapture\t%u\t%s",offset,encoded);command(line,true);offset+=n;
  }
  command("replay_capture_commit\tcapture",true);command("replay_capture_select\tcapture\t0",true);
  tick+=61001;replay_wire_expire();
  command("replay_run\tafter-idle\t01:02:03:04:05:06\tcapture",true);assert(runs==1);
  command("replay_capture_begin\tabandoned\t4194304\tVGVzdA==",true);
  for(unsigned i=0;i<121;i++) { tick+=500; command("replay_status",true); }
  assert(!upload && !profile && !length);
  command("replay_run\tmissing\t01:02:03:04:05:06\tabandoned",false);
  assert(strstr(reply,"Replay file expired")&&runs==1);
  command("replay_upload_begin\tprogress\t6",true);
  tick+=59000;command("replay_upload_chunk\tprogress\t0\te30=",true);
  tick+=59000;command("replay_status",true);assert(upload && used==2);
  command("replay_upload_chunk\twrong-token\t2\te30=",false);
  tick+=1001;command("replay_status",true);assert(!upload);
  puts("Prepared capture survives idle; abandoned upload expires without execution");
  return 0;
}
'''
        with tempfile.TemporaryDirectory() as temporary:
            folder=Path(temporary);core=ROOT/'main/replay';cjson=IDF/'components/json/cJSON'
            source=(core/'replay_wire.c').read_text()
            for header in ['esp_heap_caps.h','uart/uart_bridge.h','uart/uart_bridge_internal.h','freertos/FreeRTOS.h','freertos/task.h']:
                source=source.replace(f'#include "{header}"','')
            (folder/'replay_wire.c').write_text(source)
            (folder/'esp_http_server.h').write_text('typedef int esp_err_t; typedef void *httpd_handle_t;\n')
            (folder/'test.c').write_text(host)
            (folder/'input.pcapng').write_bytes(pcapng(example()))
            binary=folder/'test'
            subprocess.run(['cc','-std=c17','-Wall','-Wextra','-Werror','-fsanitize=address,undefined',
                f'-I{folder}',f'-I{core}',f'-I{cjson}',f'-I{ROOT}/components/uart_wire',f'-I{ROOT}/components/pcapng',
                str(folder/'test.c'),str(core/'replay_profile.c'),str(core/'replay_capture.c'),str(cjson/'cJSON.c'),
                str(ROOT/'components/uart_wire/wire.c'),str(ROOT/'components/pcapng/capture_codec.c'),'-lm','-o',str(binary)],check=True)
            subprocess.run([str(binary),str(folder/'input.pcapng')],check=True)
