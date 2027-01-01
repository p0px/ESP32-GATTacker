#include "replay_capture.h"
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
  if (argc!=3) return 3;
  FILE *f=fopen(argv[1],"rb"); if (!f) return 3;
  fseek(f,0,SEEK_END); long size=ftell(f); rewind(f);
  if (size<0 || size>REPLAY_CAPTURE_MAX) { fclose(f); return 3; }
  uint8_t *bytes=malloc(size?size:1);
  if (!bytes || fread(bytes,1,size,f)!=(size_t)size) { fclose(f); free(bytes); return 3; }
  fclose(f);
  char error[128]; ReplayConnection rows[REPLAY_CONNECTION_MAX];
  int count=replay_capture_list(bytes,size,rows,error), index=atoi(argv[2]);
  cJSON *profile=NULL;
  if (count>0 && index>=0 && index<count) profile=replay_capture_profile(bytes,size,&rows[index],"Test action",error);
  if (profile) {
    char *json=cJSON_PrintUnformatted(profile); puts(json); free(json); cJSON_Delete(profile);
  } else fprintf(stderr,"%s\n",error);
  free(bytes); return profile?0:2;
}
