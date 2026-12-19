// usbdevfs 等时传输封装：分配 / 提交 / 回收 / 丢弃等时 URB。
#pragma once

#include <cstddef>
#include <cstdint>

struct usbdevfs_urb;

namespace usbdirect {

// 一个等时 URB 及其缓冲。缓冲按「包数据首尾相接」布局，
// 内核会依据 iso_frame_desc[i].length 累加出每个包的偏移。
struct IsoUrb {
    usbdevfs_urb* urb = nullptr;
    uint8_t* buffer = nullptr;
    int packets = 0;
    int packetBytes = 0;   // 每包缓冲上限（IN 包固定；OUT 包为最大包长）
    bool isFeedback = false;
    bool inFlight = false;
    // 本次提交里真正来自音频数据的帧数（其余是欠载 / 预热补的静音）：
    // 统计时只算这些帧，否则「已送达」会把静音也计入，出现已送达 > 已写入的假象。
    int64_t realFrames = 0;
    // 本 URB 换过几次内存：实时线程里分配内存很贵，最多换几次，避免反复分配拖垮整条流。
    int rebuilds = 0;
    int error = 0;         // 最近一次提交失败的 errno
    void* owner = nullptr; // 所属引擎；回收到的 URB 必须先核对归属再处理
};

class UsbdevfsTransport {
public:
    UsbdevfsTransport() = default;

    // 绑定 usbdevfs 文件描述符并查询总线速率；fd 无效时返回 false。
    bool Open(int fd);
    int fd() const { return fd_; }
    // USB_SPEED_*（1=LOW 2=FULL 3=HIGH 4=WIRELESS 5=SUPER 6=SUPER_PLUS），未知为 0。
    int Speed() const { return speed_; }
    int LastReapErrno() const { return lastReapErrno_; }

    IsoUrb* AllocIso(uint8_t endpoint, int packets, int packetBytes, bool isFeedback);
    // 换一块全新的 URB 与缓冲（内容原样搬过去）。用于内核返回 EFAULT——
    // 说明它读不到原来那块用户内存，继续用旧内存只会一直失败。
    bool Rebuild(IsoUrb* holder);
    void FreeIso(IsoUrb* holder);

    bool Submit(IsoUrb* holder);
    // 1 = 拿到已完成的 URB；0 = 暂时没有；-1 = 传输层错误（见 LastReapErrno）。
    int Reap(IsoUrb** out);
    // 丢弃在飞 URB；内核随后会以错误状态完成它。已完成的 URB 忽略。
    void Discard(IsoUrb* holder);
    // 清除端点 halt（EPIPE 之后必须清 halt 才能继续发包）；成功返回 true。
    bool ClearHalt(uint8_t endpoint);
    // 切换接口备用设置：把流重新初始化（等价于用户手动暂停 / 恢复），用于让 DAC 重新锁定。
    bool SetInterface(uint8_t interfaceNumber, uint8_t altSetting);

private:
    int fd_ = -1;
    int speed_ = 0;
    int lastReapErrno_ = 0;
};

}  // namespace usbdirect
