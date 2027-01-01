#include "replay_capture.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { uint32_t iface, frame; double ms; bool received; } Packet;
typedef bool (*Visit)(void *, const uint8_t *, size_t, Packet, char *);
static bool fail(char *error, const char *message) { snprintf(error,128,"%s",message); return false; }
static unsigned le16(const uint8_t *p) { return p[0] | (unsigned)p[1]<<8; }
static uint32_t number(const uint8_t *p, bool le) {
  return le ? (uint32_t)p[0]|(uint32_t)p[1]<<8|(uint32_t)p[2]<<16|(uint32_t)p[3]<<24 :
              (uint32_t)p[3]|(uint32_t)p[2]<<8|(uint32_t)p[1]<<16|(uint32_t)p[0]<<24;
}
static unsigned word(const uint8_t *p, bool le) { return le?le16(p):(unsigned)p[0]*256+p[1]; }
static size_t aligned(size_t n) { return (n+3)&~(size_t)3; }
static bool packet(Visit visit, void *context, const uint8_t *p, size_t n, Packet meta, char *error) {
  if (n<7 || n>1033 || number(p,false)>1) return fail(error,"Truncated HCI packet or missing direction");
  meta.received=number(p,false)!=0; p+=4; n-=4;
  size_t expected=p[0]==1 && n>=4?p[3]+4U:p[0]==2 && n>=5?le16(p+3)+5U:
                  p[0]==4 && n>=3?p[2]+3U:0;
  if (expected!=n) return fail(error,"Invalid HCI packet length or type");
  return visit(context,p,n,meta,error);
}
static bool options(const uint8_t *p, size_t start, size_t end, bool le,
                    unsigned kind, double *tick, char *error) {
  while (start<end) {
    if (end-start<4) return fail(error,"Truncated capture option");
    unsigned key=word(p+start,le), n=word(p+start+2,le); start+=4;
    if (aligned(n)>end-start) return fail(error,"Invalid capture option length");
    if (!key) return !n && start==end ? true:fail(error,"Invalid capture option end");
    if ((kind==5 && (key==5 || key==7)) || (kind==6 && key==4)) {
      if (n!=8 || number(p+start,le) || number(p+start+4,le))
        return fail(error,"Capture reports dropped packets; record again");
    }
    if (kind==5 && key==1 && n>=19 && !memcmp(p+start,"Interrupted capture",19))
      return fail(error,"Interrupted capture; record again");
    if (kind==1 && key==9) {
      if (n!=1) return fail(error,"Invalid timestamp resolution");
      unsigned r=p[start]; *tick=1000.0/pow(r&128?2:10,r&127);
      if (!isfinite(*tick) || *tick<=0) return fail(error,"Unsupported timestamp resolution");
    }
    start+=aligned(n);
  }
  return true;
}
static bool walk(const uint8_t *p, size_t n, Visit visit, void *context, char *error) {
  if (!p || n<24 || n>REPLAY_CAPTURE_MAX) return fail(error,"Choose an HCI capture up to 4 MiB");
  uint32_t magic=number(p,true), frame=0;
  if (magic!=0x0a0d0d0a) {
    bool le=magic==0xa1b2c3d4 || magic==0xa1b23c4d;
    bool nano=magic==0xa1b23c4d || magic==0x4d3cb2a1;
    if (!le && magic!=0xd4c3b2a1 && magic!=0x4d3cb2a1) return fail(error,"Not a PCAP or PCAPNG file");
    if (word(p+4,le)!=2 || word(p+6,le)!=4 || number(p+20,le)!=201)
      return fail(error,"Capture needs Bluetooth HCI with direction (201)");
    uint32_t snap=number(p+16,le);
    for (size_t at=24;at<n;) {
      if (n-at<16) return fail(error,"Truncated PCAP record");
      uint32_t size=number(p+at+8,le), original=number(p+at+12,le), fraction=number(p+at+4,le);
      if (size!=original || size>n-at-16 || (snap && size>snap) || fraction>=(nano?1000000000U:1000000U))
        return fail(error,"Truncated or invalid PCAP packet");
      Packet m={.frame=++frame,.ms=number(p+at,le)*1000.0+fraction/(nano?1000000.0:1000.0)};
      if (!packet(visit,context,p+at+16,size,m,error)) return false;
      at+=16+size;
    }
    return frame?true:fail(error,"Capture contains no packets");
  }
  if (n<28) return fail(error,"Truncated PCAPNG header");
  bool le=number(p+8,true)==0x1a2b3c4d;
  if (number(p+8,le)!=0x1a2b3c4d || word(p+12,le)!=1) return fail(error,"Unsupported PCAPNG version");
  struct { uint32_t snap; double tick; } iface[8]; unsigned count=0;
  for (size_t at=0;at<n;) {
    if (n-at<12) return fail(error,"Truncated PCAPNG block");
    uint32_t type=number(p+at,le), size=number(p+at+4,le);
    if (size<12 || size%4 || size>n-at || number(p+at+size-4,le)!=size)
      return fail(error,"Invalid PCAPNG block length");
    const uint8_t *b=p+at; size_t end=size-4;
    if (type==0x0a0d0d0a) { if (at || size<28) return fail(error,"Select a single PCAPNG section"); }
    else if (type==1) {
      if (size<20 || count==8 || word(b+8,le)!=201) return fail(error,"Capture needs Bluetooth HCI with direction (201)");
      iface[count].snap=number(b+12,le); iface[count].tick=.001;
      if (!options(b,16,end,le,1,&iface[count].tick,error)) return false;
      count++;
    } else if (type==5 || type==6) {
      if (size<(type==5?24U:32U)) return fail(error,"Truncated PCAPNG data block");
      uint32_t id=number(b+8,le);
      if (id>=count) return fail(error,"Unknown capture interface");
      if (type==5) { if (!options(b,20,end,le,5,NULL,error)) return false; }
      else {
        uint32_t captured=number(b+20,le), original=number(b+24,le);
        if (captured!=original || captured>end-28 || aligned(captured)>end-28 ||
            (iface[id].snap && captured>iface[id].snap)) return fail(error,"Truncated captured packet");
        if (!options(b,28+aligned(captured),end,le,6,NULL,error)) return false;
        double ms=((double)number(b+12,le)*4294967296.0+number(b+16,le))*iface[id].tick;
        if (!isfinite(ms) || ms>9007199254740991.0) return fail(error,"Capture timestamp out of range");
        Packet m={.iface=id,.frame=++frame,.ms=ms};
        if (!packet(visit,context,b+28,captured,m,error)) return false;
      }
    } else if (type==2 || type==3) return fail(error,"Unsupported PCAPNG packet block");
    at+=size;
  }
  return frame?true:fail(error,"Capture contains no packets");
}
static bool connection(const uint8_t *p, size_t n, Packet m) {
  return m.received && n>=7 && p[0]==4 && p[1]==0x3e &&
         (p[3]==1 || p[3]==10 || p[3]==41) && !p[4];
}
typedef struct { ReplayConnection *rows; unsigned count; } Catalog;
static bool list_packet(void *context, const uint8_t *p, size_t n, Packet m, char *error) {
  if (!connection(p,n,m)) return true;
  if (n<(p[3]==1?22U:34U)) return fail(error,"Truncated connection event");
  if (p[7]) return true; /* Device leg only; the phone leg is not a replay target. */
  Catalog *c=context;
  if (c->count==REPLAY_CONNECTION_MAX) return fail(error,"More than 50 connections; choose a shorter capture");
  ReplayConnection *r=&c->rows[c->count++];
  *r=(ReplayConnection){.frame=m.frame,.iface=m.iface,.handle=le16(p+5)};
  snprintf(r->mac,sizeof(r->mac),"%02X:%02X:%02X:%02X:%02X:%02X",p[14],p[13],p[12],p[11],p[10],p[9]);
  return true;
}
int replay_capture_list(const uint8_t *p, size_t n, ReplayConnection rows[REPLAY_CONNECTION_MAX], char error[128]) {
  Catalog c={.rows=rows}; error[0]=0;
  if (!walk(p,n,list_packet,&c,error)) return -1;
  if (!c.count) { fail(error,"Connection start missing; record before connecting"); return -1; }
  return (int)c.count;
}

typedef struct { uint16_t start,end; char uuid[37]; } Service;
typedef struct { uint16_t start,handle; uint8_t properties; char uuid[37]; } Characteristic;
typedef struct { uint16_t handle; char uuid[37]; } Descriptor;
typedef struct { uint8_t code; uint16_t handle,length; uint8_t value[244]; double time,end; } Operation;
typedef struct {
  const ReplayConnection *selected;
  bool ended;
  double last;
  struct { uint8_t data[1028]; unsigned used,size; double time; } part[2];
  uint8_t request[21]; unsigned request_size; int request_event;
  unsigned services,chars,descs,ops;
  Service service[128]; Characteristic characteristic[512]; Descriptor descriptor[1024];
  Operation operation[64];
} Decoder;
static bool uuid(const uint8_t *p, unsigned n, char out[37]) {
  if (n!=2 && n!=4 && n!=16) return false;
  char raw[33];
  for (unsigned i=0;i<n;i++) snprintf(raw+i*2,3,"%02x",p[n-i-1]);
  if (n!=16) strcpy(out,raw);
  else {
    snprintf(out,37,"%.8s-%.4s-%.4s-%.4s-%.12s",raw,raw+8,raw+12,raw+16,raw+20);
    if (!strncmp(out,"0000",4) && !strcmp(out+8,"-0000-1000-8000-00805f9b34fb")) {
      memmove(out,out+4,4); out[4]=0;
    }
  }
  return true;
}
static bool discovery(Decoder *d, const uint8_t *p, unsigned n, char *error) {
  unsigned width=n>=2?(p[0]==5?(p[1]==1?4:p[1]==2?18:0):p[1]):0;
  if (!width || n<=2 || (n-2)%width) return fail(error,"Malformed discovery response");
  char declared[37]="";
  if (d->request[0]!=4 && !uuid(d->request+5,d->request_size-5,declared)) return fail(error,"Malformed discovery request");
  for (unsigned at=2;at<n;at+=width) {
    const uint8_t *r=p+at; unsigned start=le16(r);
    if (!start || start<le16(d->request+1) || start>le16(d->request+3)) return fail(error,"Discovery outside requested range");
    if (p[0]==0x11) {
      if ((strcmp(declared,"2800") && strcmp(declared,"2801")) || (width!=6 && width!=20) || le16(r+2)<start)
        return fail(error,"Invalid service discovery");
      unsigned i=0; while (i<d->services && d->service[i].start!=start) i++;
      if (i==128) return fail(error,"Too many services");
      if (i==d->services) d->services++;
      d->service[i].start=start; d->service[i].end=le16(r+2); uuid(r+4,width-4,d->service[i].uuid);
    } else if (p[0]==9 && !strcmp(declared,"2803")) {
      if ((width!=7 && width!=21) || le16(r+3)<=start) return fail(error,"Invalid characteristic discovery");
      unsigned i=0; while (i<d->chars && d->characteristic[i].start!=start) i++;
      if (i==512) return fail(error,"Too many characteristics");
      if (i==d->chars) d->chars++;
      d->characteristic[i].start=start; d->characteristic[i].handle=le16(r+3);
      d->characteristic[i].properties=r[2]; uuid(r+5,width-5,d->characteristic[i].uuid);
    } else if (p[0]==5) {
      unsigned i=0; while (i<d->descs && d->descriptor[i].handle!=start) i++;
      if (i==1024) return fail(error,"Too many descriptors");
      if (i==d->descs) d->descs++;
      d->descriptor[i].handle=start; uuid(r+2,width-2,d->descriptor[i].uuid);
    } else if (strcmp(declared,"2802")) return fail(error,"Unsupported read-by-type; record a direct read");
  }
  return true;
}
static bool operation(Decoder *d, const uint8_t *p, unsigned n, double time, char *error) {
  if (d->ops==64) return fail(error,"More than 64 operations; record one short action");
  Operation *o=&d->operation[d->ops++];
  o->code=p[0]; o->handle=le16(p+1); o->time=o->end=time;
  if (p[0]==0x12 || p[0]==0x52) {
    o->length=n-3; memcpy(o->value,p+3,o->length);
  }
  return true;
}
static bool att(Decoder *d, const uint8_t *p, unsigned n, bool received, double time, char *error) {
  if (!n) return fail(error,"Empty ATT packet");
  unsigned code=p[0];
  if (code==2 || code==3) return n==3?true:fail(error,"Malformed MTU exchange");
  if (!received) {
    if (code==0x1e) return n==1?true:fail(error,"Malformed indication confirmation");
    bool app=code==0x0a || code==0x12 || code==0x52;
    if (!app && code!=4 && code!=8 && code!=0x10) return fail(error,"Unsupported ATT operation");
    if (app ? (code==0x0a?n!=3:n<=3 || n>247) : (code==4?n!=5:n!=7 && n!=21))
      return fail(error,"Malformed or oversized ATT operation");
    if (code!=0x52) {
      if (d->request_size) return fail(error,"Required reply missing before next request");
      d->request_size=app?3:n; memcpy(d->request,p,d->request_size);
      d->request_event=app?(int)d->ops:-1;
    }
    return !app || operation(d,p,n,time,error);
  }
  if (code==0x1b || code==0x1d) return n>=3?operation(d,p,n,time,error):fail(error,"Malformed update");
  if (!d->request_size) return fail(error,"Reply without request; record complete connection");
  if (code==1) {
    if (n!=5 || p[1]!=d->request[0]) return fail(error,"Malformed ATT error");
    if (p[4]!=10 || (p[1]!=4 && p[1]!=8 && p[1]!=0x10)) return fail(error,"Captured operation rejected or requires authentication");
  } else {
    if (code!=d->request[0]+1U) return fail(error,"Unexpected ATT reply");
    if ((code==5 || code==9 || code==0x11) && !discovery(d,p,n,error)) return false;
    if (code==0x13 && n!=1) return fail(error,"Malformed write response");
    if (d->request_event>=0) d->operation[d->request_event].end=time;
  }
  d->request_size=0;
  return true;
}
static bool decode_packet(void *context, const uint8_t *p, size_t n, Packet m, char *error) {
  Decoder *d=context; const ReplayConnection *s=d->selected;
  if (d->ended || m.iface!=s->iface || m.frame<=s->frame) return true;
  if (connection(p,n,m)) {
    if (le16(p+5)==s->handle) return fail(error,"Connection handle reused without disconnect");
    return true;
  }
  if (m.received && p[0]==4 && (p[1]==5 || p[1]==8 || p[1]==0x59)) {
    if (n<7) return fail(error,"Truncated link event");
    if (!p[3] && le16(p+4)==s->handle) {
      if (p[1]==5) d->ended=true;
      else if (p[6]) return fail(error,"Encrypted connections are unsupported");
    }
    return true;
  }
  if (p[0]!=2 || (le16(p+1)&0xfff)!=s->handle) return true;
  if (m.ms<d->last) return fail(error,"Packets out of timestamp order");
  d->last=m.ms;
  unsigned direction=m.received, flags=(p[2]>>4)&3, len=n-5; const uint8_t *fragment=p+5;
  if (flags==1) {
    if (!d->part[direction].used || !len) return fail(error,"Missing first ACL fragment");
  } else {
    if (d->part[direction].used || flags==3 || p[2]&0xc0 || len<4) return fail(error,"Invalid or incomplete ACL fragments");
    unsigned size=le16(fragment)+4;
    if (size<=4 || size>1028) return fail(error,"Unsupported L2CAP size");
    d->part[direction].size=size; d->part[direction].time=m.ms;
  }
  unsigned used=d->part[direction].used, size=d->part[direction].size;
  if (len>size-used) return fail(error,"ACL fragment exceeds packet size");
  memcpy(d->part[direction].data+used,fragment,len); d->part[direction].used+=len;
  if (d->part[direction].used!=size) return true;
  d->part[direction].used=0;
  const uint8_t *body=d->part[direction].data; unsigned cid=le16(body+2);
  if (cid==5) return true;
  if (cid!=4) return fail(error,"Pairing or non-ATT traffic is unsupported");
  return att(d,body+4,size-4,m.received,d->part[direction].time,error);
}
/* Resolve captured handles to unique live selectors only after complete discovery. */
static bool selector(Decoder *d, unsigned handle, ReplayStep *step, unsigned *properties, char *error) {
  Characteristic *ch=NULL; Service *service=NULL; Descriptor *desc=NULL;
  for (unsigned i=0;i<d->chars;i++) if (d->characteristic[i].handle==handle) {
    if (ch) return fail(error,"Overlapping characteristics");
    ch=&d->characteristic[i];
  }
  if (!ch) {
    for (unsigned i=0;i<d->descs;i++) if (d->descriptor[i].handle==handle) desc=&d->descriptor[i];
    if (desc) for (unsigned i=0;i<d->chars;i++) if (d->characteristic[i].handle<handle &&
        (!ch || d->characteristic[i].start>ch->start)) ch=&d->characteristic[i];
  }
  if (!ch) return fail(error,"Discovery missing; record from before connecting");
  for (unsigned i=0;i<d->services;i++) if (d->service[i].start<ch->start &&
      d->service[i].end>=handle && d->service[i].end>=ch->handle) {
    if (service) return fail(error,"Ambiguous service discovery");
    service=&d->service[i];
  }
  if (!service) return fail(error,"Service discovery missing");
  unsigned end=service->end;
  for (unsigned i=0;i<d->chars;i++) if (d->characteristic[i].start>ch->start && d->characteristic[i].start<=end)
    end=d->characteristic[i].start-1;
  if (handle>end) return fail(error,"Descriptor discovery missing");
  for (unsigned i=0;i<d->services;i++) if (&d->service[i]!=service && !strcmp(d->service[i].uuid,service->uuid))
    return fail(error,"Multiple service instances cannot be replayed");
  for (unsigned i=0;i<d->chars;i++) if (&d->characteristic[i]!=ch && d->characteristic[i].start>service->start &&
      d->characteristic[i].handle<=service->end && !strcmp(d->characteristic[i].uuid,ch->uuid))
    return fail(error,"Multiple characteristic instances cannot be replayed");
  if (desc) for (unsigned i=0;i<d->descs;i++) if (&d->descriptor[i]!=desc && d->descriptor[i].handle>ch->handle &&
      d->descriptor[i].handle<=end && !strcmp(d->descriptor[i].uuid,desc->uuid))
    return fail(error,"Multiple descriptor instances cannot be replayed");
  if (desc && (!strcmp(desc->uuid,"2800") || !strcmp(desc->uuid,"2801") || !strcmp(desc->uuid,"2802") || !strcmp(desc->uuid,"2803")))
    return fail(error,"Attribute declaration is not an application value");
  strcpy(step->service,service->uuid); strcpy(step->characteristic,ch->uuid);
  if (desc) strcpy(step->descriptor,desc->uuid);
  *properties=ch->properties; return true;
}
static cJSON *convert(Decoder *d, const char *name, char *error) {
  cJSON *root=cJSON_CreateObject(), *setup=cJSON_CreateArray(), *steps=cJSON_CreateArray(), *target=cJSON_CreateObject();
  if (!root || !setup || !steps || !target) { cJSON_Delete(root); cJSON_Delete(setup); cJSON_Delete(steps); cJSON_Delete(target); fail(error,"Out of memory"); return NULL; }
  cJSON_AddNumberToObject(root,"version",1); cJSON_AddStringToObject(root,"name",name);
  cJSON_AddStringToObject(target,"mac",d->selected->mac); cJSON_AddItemToObject(root,"target",target);
  cJSON_AddItemToObject(root,"setup",setup); cJSON_AddItemToObject(root,"steps",steps);
  bool application=false; double end=0; unsigned count=0;
  Operation *previous=NULL;
  for (unsigned i=0;i<d->ops;i++) {
    Operation *o=&d->operation[i]; ReplayStep s={0}; unsigned properties;
    /* Status bursts vary with the device's current state. One matching update
     * satisfies a burst from the same characteristic; later command timing is
     * still measured from the retained update, not from the skipped packet. */
    if (previous && (o->code==0x1b || o->code==0x1d) &&
        previous->code==o->code && previous->handle==o->handle &&
        o->time-previous->time<=250) continue;
    if (!selector(d,o->handle,&s,&properties,error)) goto bad;
    const char *op=NULL,*mode=NULL;
    if (!strcmp(s.descriptor,"2902")) {
      if (o->code!=0x12 || o->length!=2 || le16(o->value)<1 || le16(o->value)>3 ||
          (properties & (le16(o->value)<<4))!=(le16(o->value)<<4)) {
        fail(error,"Unsupported subscription change; stop after the action reply"); goto bad;
      }
      op="subscribe"; mode=le16(o->value)==1?"notify":le16(o->value)==2?"indicate":"both"; s.descriptor[0]=0;
    } else if (o->code==0x0a) {
      if (!s.descriptor[0] && !(properties&2)) { fail(error,"Read conflicts with characteristic properties"); goto bad; }
      op="read"; application=true;
    } else if (o->code==0x1b || o->code==0x1d) {
      if (s.descriptor[0]) { fail(error,"Update cannot target a descriptor"); goto bad; }
      op="expect"; mode=o->code==0x1b?"notify":"indicate";
    } else {
      if ((!s.descriptor[0] && !(properties&(o->code==0x12?8:4))) || (s.descriptor[0] && o->code!=0x12)) {
        fail(error,"Write conflicts with characteristic properties"); goto bad;
      }
      op="write"; mode=o->code==0x12?"request":"command"; application=true;
    }
    cJSON *dest=application?steps:setup;
    double gap=i?round(o->time-end):0;
    if (gap>=30 && strcmp(op,"expect")) {
      if (gap>30000) { fail(error,"Pause exceeds 30 seconds; use a shorter capture"); goto bad; }
      cJSON *delay=cJSON_CreateObject(); if (!delay) { fail(error,"Out of memory"); goto bad; }
      cJSON_AddStringToObject(delay,"op","delay"); cJSON_AddNumberToObject(delay,"ms",gap); cJSON_AddItemToArray(dest,delay); count++;
    }
    cJSON *j=cJSON_CreateObject(); if (!j) { fail(error,"Out of memory"); goto bad; }
    cJSON_AddItemToArray(dest,j); count++;
    cJSON_AddStringToObject(j,"op",op); cJSON_AddStringToObject(j,"service",s.service);
    cJSON_AddStringToObject(j,"characteristic",s.characteristic);
    if (s.descriptor[0]) cJSON_AddStringToObject(j,"descriptor",s.descriptor);
    if (mode) cJSON_AddStringToObject(j,"mode",mode);
    if (!strcmp(op,"expect")) {
      if (gap>30000) { fail(error,"Captured reply exceeds 30 seconds"); goto bad; }
      if (gap>4000) cJSON_AddNumberToObject(j,"ms",fmin(30000,gap+1000));
    }
    if (!strcmp(op,"write")) {
      char hex[489]; for (unsigned k=0;k<o->length;k++) snprintf(hex+k*2,3,"%02x",o->value[k]);
      cJSON_AddStringToObject(j,"value",hex);
    }
    if (count>64) { fail(error,"More than 64 steps; use a shorter capture"); goto bad; }
    if (o->end>end) end=o->end;
    previous=o;
  }
  ReplayProfile *validated=replay_profile_parse(root,error);
  if (!validated) goto bad;
  free(validated);
  char *encoded=cJSON_PrintUnformatted(root);
  bool fits=encoded && strlen(encoded)<=REPLAY_FILE_MAX; free(encoded);
  if (!fits) { fail(error,"Converted action exceeds 16 KiB"); goto bad; }
  return root;
bad:
  cJSON_Delete(root); return NULL;
}
cJSON *replay_capture_profile(const uint8_t *p, size_t n, const ReplayConnection *s,
                             const char *name, char error[128]) {
  Decoder *d=calloc(1,sizeof(*d));
  if (!d) { fail(error,"Out of memory"); return NULL; }
  d->selected=s; error[0]=0; cJSON *result=NULL;
  if (walk(p,n,decode_packet,d,error)) {
    if (d->part[0].used || d->part[1].used) fail(error,"Final ACL fragment is missing");
    else if (d->request_size) fail(error,"Recording ended before a required reply");
    else result=convert(d,name,error);
  }
  free(d); return result;
}
