#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <sys/stdio.h>
#elif defined(__linux__)
#include <sys/syscall.h>
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1 << 0)
#endif
#else
#error "chatcc-file-atomic supports only macOS and Linux"
#endif

static int atomic_rename_no_replace(const char *source, const char *destination) {
#if defined(__APPLE__)
  return renameatx_np(
    AT_FDCWD,
    source,
    AT_FDCWD,
    destination,
    RENAME_EXCL
  );
#elif defined(__linux__)
  return (int)syscall(
    SYS_renameat2,
    AT_FDCWD,
    source,
    AT_FDCWD,
    destination,
    RENAME_NOREPLACE
  );
#endif
}

static int fail_errno(int value) {
  fprintf(stderr, "ERRNO %d\n", value);
  return 64;
}

static int fail_status(const char *value) {
  fprintf(stderr, "STATUS %s\n", value);
  return 65;
}

static int parse_uint64(const char *value, uint64_t *result) {
  char *end = NULL;
  errno = 0;
  unsigned long long parsed = strtoull(value, &end, 10);
  if (errno != 0 || end == value || *end != '\0') return -1;
  *result = (uint64_t)parsed;
  return 0;
}

static int same_identity(const struct stat *value, uint64_t device, uint64_t inode) {
  return (uint64_t)value->st_dev == device && (uint64_t)value->st_ino == inode;
}

static int probe_directory(const char *parent) {
  char directory[PATH_MAX];
  char source[PATH_MAX];
  char destination[PATH_MAX];
  char source_directory[PATH_MAX];
  char destination_directory[PATH_MAX];
  if (snprintf(directory, sizeof(directory), "%s/.chatcc-atomic-probe-XXXXXX", parent)
      >= (int)sizeof(directory)) {
    return fail_errno(ENAMETOOLONG);
  }
  if (mkdtemp(directory) == NULL) return fail_errno(errno);
  if (snprintf(source, sizeof(source), "%s/source", directory) >= (int)sizeof(source)
      || snprintf(destination, sizeof(destination), "%s/destination", directory)
        >= (int)sizeof(destination)
      || snprintf(source_directory, sizeof(source_directory), "%s/source-directory", directory)
        >= (int)sizeof(source_directory)
      || snprintf(destination_directory, sizeof(destination_directory), "%s/destination-directory", directory)
        >= (int)sizeof(destination_directory)) {
    rmdir(directory);
    return fail_errno(ENAMETOOLONG);
  }

  int source_fd = open(source, O_CREAT | O_EXCL | O_WRONLY, 0600);
  if (source_fd < 0) {
    rmdir(directory);
    return fail_errno(errno);
  }
  int destination_fd = open(destination, O_CREAT | O_EXCL | O_WRONLY, 0600);
  if (destination_fd < 0) {
    int saved = errno;
    close(source_fd);
    unlink(source);
    rmdir(directory);
    return fail_errno(saved);
  }
  if (write(source_fd, "source", 6) != 6 || write(destination_fd, "target", 6) != 6) {
    int saved = errno == 0 ? EIO : errno;
    close(source_fd);
    close(destination_fd);
    unlink(source);
    unlink(destination);
    rmdir(directory);
    return fail_errno(saved);
  }
  close(source_fd);
  close(destination_fd);

  errno = 0;
  int result = atomic_rename_no_replace(source, destination);
  int saved = errno;
  struct stat source_stat;
  struct stat destination_stat;
  int source_ok = lstat(source, &source_stat) == 0;
  int destination_ok = lstat(destination, &destination_stat) == 0;
  unlink(source);
  unlink(destination);
  if (result == 0 || saved != EEXIST || !source_ok || !destination_ok) {
    rmdir(directory);
    return fail_status("PROBE_NO_REPLACE_FAILED");
  }

  if (mkdir(source_directory, 0700) != 0 || mkdir(destination_directory, 0700) != 0) {
    int directory_errno = errno;
    rmdir(source_directory);
    rmdir(destination_directory);
    rmdir(directory);
    return fail_errno(directory_errno);
  }
  errno = 0;
  result = atomic_rename_no_replace(source_directory, destination_directory);
  saved = errno;
  source_ok = lstat(source_directory, &source_stat) == 0 && S_ISDIR(source_stat.st_mode);
  destination_ok = lstat(destination_directory, &destination_stat) == 0
    && S_ISDIR(destination_stat.st_mode);
  rmdir(source_directory);
  rmdir(destination_directory);
  rmdir(directory);
  if (result == 0 || saved != EEXIST || !source_ok || !destination_ok) {
    return fail_status("PROBE_DIRECTORY_NO_REPLACE_FAILED");
  }
  return 0;
}

static int rename_no_replace(const char *source, const char *destination) {
  if (atomic_rename_no_replace(source, destination) != 0) {
    return fail_errno(errno);
  }
  return 0;
}

static int publish_owned(
  const char *source,
  const char *destination,
  uint64_t expected_device,
  uint64_t expected_inode
) {
  struct stat source_stat;
  if (lstat(source, &source_stat) != 0) return fail_errno(errno);
  if (!S_ISREG(source_stat.st_mode)
      || !same_identity(&source_stat, expected_device, expected_inode)) {
    return fail_status("OWNERSHIP_MISMATCH");
  }
  if (atomic_rename_no_replace(source, destination) != 0) {
    return fail_errno(errno);
  }

  struct stat published_stat;
  if (lstat(destination, &published_stat) == 0
      && S_ISREG(published_stat.st_mode)
      && same_identity(&published_stat, expected_device, expected_inode)) {
    return 0;
  }
  if (atomic_rename_no_replace(destination, source) == 0) {
    return fail_status("OWNERSHIP_MISMATCH_RESTORED");
  }
  return fail_status("OWNERSHIP_MISMATCH_UNRESTORED");
}

static int discard_owned(
  const char *source,
  const char *quarantine,
  uint64_t expected_device,
  uint64_t expected_inode
) {
  struct stat source_stat;
  if (lstat(source, &source_stat) != 0) return fail_errno(errno);
  if (!S_ISREG(source_stat.st_mode)
      || !same_identity(&source_stat, expected_device, expected_inode)) {
    return fail_status("OWNERSHIP_MISMATCH");
  }
  if (atomic_rename_no_replace(source, quarantine) != 0) {
    return fail_errno(errno);
  }

  struct stat quarantine_stat;
  if (lstat(quarantine, &quarantine_stat) != 0
      || !S_ISREG(quarantine_stat.st_mode)
      || !same_identity(&quarantine_stat, expected_device, expected_inode)) {
    if (atomic_rename_no_replace(quarantine, source) == 0) {
      return fail_status("OWNERSHIP_MISMATCH_RESTORED");
    }
    return fail_status("OWNERSHIP_MISMATCH_UNRESTORED");
  }
  if (unlink(quarantine) != 0) return fail_errno(errno);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "probe") == 0) {
    return probe_directory(argv[2]);
  }
  if (argc == 4 && strcmp(argv[1], "rename-no-replace") == 0) {
    return rename_no_replace(argv[2], argv[3]);
  }
  if (argc == 6
      && (strcmp(argv[1], "publish-owned") == 0
        || strcmp(argv[1], "discard-owned") == 0)) {
    uint64_t device = 0;
    uint64_t inode = 0;
    if (parse_uint64(argv[4], &device) != 0 || parse_uint64(argv[5], &inode) != 0) {
      return fail_errno(EINVAL);
    }
    if (strcmp(argv[1], "publish-owned") == 0) {
      return publish_owned(argv[2], argv[3], device, inode);
    }
    return discard_owned(argv[2], argv[3], device, inode);
  }
  fprintf(stderr, "USAGE\n");
  return 64;
}
