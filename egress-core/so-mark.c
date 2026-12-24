// LD_PRELOAD shim: set SO_MARK on every AF_INET/AF_INET6 socket so traffic
// bypasses Throne's nft redirect (mark 0x2024/0x2025 returns early in the
// `inet sing-box` table and routes via main -> eth0 direct).
// Build: gcc -shared -fPIC -O2 -o so-mark.so so-mark.c -ldl
// Use:   LD_PRELOAD=.../so-mark.so OMP_SO_MARK=0x2024 curl ...
#define _GNU_SOURCE
#include <sys/socket.h>
#include <dlfcn.h>
#include <stdlib.h>
#include <arpa/inet.h>

static int (*real_socket)(int, int, int) = NULL;

int socket(int domain, int type, int protocol) {
  if (!real_socket) real_socket = dlsym(RTLD_NEXT, "socket");
  int fd = real_socket(domain, type, protocol);
  if (fd >= 0 && (domain == AF_INET || domain == AF_INET6)) {
    const char *env = getenv("OMP_SO_MARK");
    int mark = env ? (int)strtol(env, NULL, 0) : 0x2024;
    setsockopt(fd, SOL_SOCKET, SO_MARK, &mark, sizeof(mark));
  }
  return fd;
}
