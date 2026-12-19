// 等时包调度：按「每个服务间隔应送出的帧数」做 32 位定点累加。
#pragma once

#include <cstdint>

namespace usbdirect {

class PacketScheduler {
public:
    void Init(uint32_t nominalRateHz, uint32_t serviceIntervalUs, uint32_t maxFramesPerPacket) {
        nominalRateHz_ = nominalRateHz == 0 ? 48000 : nominalRateHz;
        serviceIntervalUs_ = serviceIntervalUs == 0 ? 1000 : serviceIntervalUs;
        maxFramesPerPacket_ = maxFramesPerPacket;
        acc_ = 0;
        SetRate(nominalRateHz_);
    }

    // 切换生效速率（反馈端点给出新值时调用）；0 表示回到名义速率。
    void SetRate(uint32_t rateHz) {
        const uint32_t rate = rateHz == 0 ? nominalRateHz_ : rateHz;
        SetRateQ32(static_cast<uint64_t>(rate) << 32);
    }

    // 直接给出 Q32 定点速率：异步反馈的亚赫兹精度得以保留，高采样率下不会累计漂移。
    void SetRateQ32(uint64_t rateQ32) {
        uint64_t intervals = 1000000ull / serviceIntervalUs_;
        if (intervals == 0) intervals = 1;
        framesPerIntervalQ32_ = rateQ32 / intervals;
    }

    // 下一个等时包应携带的帧数（不超过包长上限）。
    uint32_t Next() {
        acc_ += framesPerIntervalQ32_;
        uint64_t frames = acc_ >> 32;
        acc_ &= 0xFFFFFFFFull;
        if (frames > maxFramesPerPacket_) frames = maxFramesPerPacket_;
        return static_cast<uint32_t>(frames);
    }

    void Reset() { acc_ = 0; }

private:
    uint32_t nominalRateHz_ = 48000;
    uint32_t serviceIntervalUs_ = 1000;
    uint32_t maxFramesPerPacket_ = 0;
    uint64_t framesPerIntervalQ32_ = 0;
    uint64_t acc_ = 0;
};

}  // namespace usbdirect
