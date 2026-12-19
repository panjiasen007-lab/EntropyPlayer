#include "usbdevfs_transport.h"

#include <errno.h>
#include <linux/usbdevice_fs.h>
#include <sys/ioctl.h>
#include <unistd.h>

#include <cstdlib>
#include <cstring>

namespace usbdirect {

bool UsbdevfsTransport::Open(int fd) {
    if (fd < 0) return false;
    fd_ = fd;
    int speed = 0;
    if (ioctl(fd_, USBDEVFS_GET_SPEED, &speed) == 0) speed_ = speed;
    return true;
}

IsoUrb* UsbdevfsTransport::AllocIso(uint8_t endpoint, int packets, int packetBytes,
                                    bool isFeedback) {
    if (packets <= 0 || packetBytes <= 0) return nullptr;
    const size_t urbSize =
        sizeof(struct usbdevfs_urb) + static_cast<size_t>(packets) * sizeof(struct usbdevfs_iso_packet_desc);
    auto* holder = new IsoUrb();
    holder->urb = static_cast<struct usbdevfs_urb*>(std::calloc(1, urbSize));
    holder->buffer = static_cast<uint8_t*>(std::calloc(static_cast<size_t>(packets), static_cast<size_t>(packetBytes)));
    if (holder->urb == nullptr || holder->buffer == nullptr) {
        FreeIso(holder);
        return nullptr;
    }
    holder->packets = packets;
    holder->packetBytes = packetBytes;
    holder->isFeedback = isFeedback;
    std::memset(holder->urb, 0, urbSize);
    holder->urb->type = USBDEVFS_URB_TYPE_ISO;
    holder->urb->endpoint = endpoint;
    holder->urb->flags = USBDEVFS_URB_ISO_ASAP;
    holder->urb->buffer = holder->buffer;
    holder->urb->buffer_length = packets * packetBytes;
    holder->urb->number_of_packets = packets;
    holder->urb->usercontext = holder;
    // IN 包（反馈）每包长度固定；OUT 包长度由调用方逐包填写。
    for (int i = 0; i < packets; ++i) {
        holder->urb->iso_frame_desc[i].length = isFeedback ? packetBytes : 0;
        holder->urb->iso_frame_desc[i].actual_length = 0;
        holder->urb->iso_frame_desc[i].status = 0;
    }
    return holder;
}

void UsbdevfsTransport::FreeIso(IsoUrb* holder) {
    if (holder == nullptr) return;
    if (holder->urb != nullptr) std::free(holder->urb);
    if (holder->buffer != nullptr) std::free(holder->buffer);
    delete holder;
}

bool UsbdevfsTransport::Rebuild(IsoUrb* holder) {
    if (holder == nullptr || holder->packets <= 0 || holder->packetBytes <= 0) return false;
    if (holder->inFlight) return false;  // 在飞的 URB 绝不能换内存
    const size_t urbSize =
        sizeof(struct usbdevfs_urb) + static_cast<size_t>(holder->packets) * sizeof(struct usbdevfs_iso_packet_desc);
    const size_t bufferSize = static_cast<size_t>(holder->packets) * static_cast<size_t>(holder->packetBytes);
    auto* urb = static_cast<struct usbdevfs_urb*>(std::calloc(1, urbSize));
    auto* buffer = static_cast<uint8_t*>(std::calloc(1, bufferSize));
    if (urb == nullptr || buffer == nullptr) {
        std::free(urb);
        std::free(buffer);
        return false;
    }
    // 已填好的包数据原样搬过去：这一组帧已经离开环形缓冲，丢了就真的丢了。
    if (holder->buffer != nullptr) std::memcpy(buffer, holder->buffer, bufferSize);
    const uint8_t endpoint = holder->urb != nullptr ? holder->urb->endpoint : 0;
    int bufferLength = static_cast<int>(bufferSize);
    if (holder->urb != nullptr) {
        if (holder->urb->buffer_length > 0) bufferLength = holder->urb->buffer_length;
        for (int i = 0; i < holder->packets; ++i) {
            urb->iso_frame_desc[i].length = holder->urb->iso_frame_desc[i].length;
        }
        std::free(holder->urb);
    }
    if (holder->buffer != nullptr) std::free(holder->buffer);
    holder->urb = urb;
    holder->buffer = buffer;
    urb->type = USBDEVFS_URB_TYPE_ISO;
    urb->endpoint = endpoint;
    urb->flags = USBDEVFS_URB_ISO_ASAP;
    urb->buffer = buffer;
    urb->buffer_length = bufferLength;
    urb->number_of_packets = holder->packets;
    urb->usercontext = holder;
    return true;
}

bool UsbdevfsTransport::Submit(IsoUrb* holder) {
    if (holder == nullptr || holder->urb == nullptr || fd_ < 0) return false;
    holder->error = 0;
    // 一律走 ISO_ASAP 由内核挑帧：显式帧号链在真机上会造成调度重叠（卡碟 + 滋滋声），已回退。
    holder->urb->flags |= USBDEVFS_URB_ISO_ASAP;
    if (ioctl(fd_, USBDEVFS_SUBMITURB, holder->urb) != 0) {
        holder->error = errno;
        return false;
    }
    holder->inFlight = true;
    return true;
}

int UsbdevfsTransport::Reap(IsoUrb** out) {
    if (fd_ < 0) return -1;
    struct usbdevfs_urb* urb = nullptr;
    if (ioctl(fd_, USBDEVFS_REAPURBNDELAY, &urb) == 0 && urb != nullptr) {
        // 归属与 inFlight 由调用方核对后再清：同一 fd 上若残留别的引擎的 URB，
        // 绝不能把它当成本引擎的 URB 处理（否则计数错乱并重复提交）。
        *out = static_cast<IsoUrb*>(urb->usercontext);
        return 1;
    }
    const int err = errno;
    if (err == EAGAIN || err == EWOULDBLOCK || err == EINTR) return 0;
    lastReapErrno_ = err;
    return -1;
}

void UsbdevfsTransport::Discard(IsoUrb* holder) {
    if (holder == nullptr || holder->urb == nullptr || !holder->inFlight || fd_ < 0) return;
    // 已完成的 URB 会返回 EINVAL，忽略即可。
    ioctl(fd_, USBDEVFS_DISCARDURB, holder->urb);
}

bool UsbdevfsTransport::ClearHalt(uint8_t endpoint) {
    if (fd_ < 0) return false;
    unsigned int target = endpoint;
    return ioctl(fd_, USBDEVFS_CLEAR_HALT, &target) == 0;
}

bool UsbdevfsTransport::SetInterface(uint8_t interfaceNumber, uint8_t altSetting) {
    if (fd_ < 0) return false;
    struct usbdevfs_setinterface request;
    std::memset(&request, 0, sizeof(request));
    request.interface = interfaceNumber;
    request.altsetting = altSetting;
    return ioctl(fd_, USBDEVFS_SETINTERFACE, &request) == 0;
}

}  // namespace usbdirect
