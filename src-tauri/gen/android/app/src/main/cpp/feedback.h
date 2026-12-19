// 异步端点的反馈速率解析与平滑（对齐 Linux snd-usb-audio 的自动移位算法）。
#pragma once

#include <cstdint>

namespace usbdirect {

// 反馈端点的原始值解析：不同厂商对「每帧 / 每毫秒 / 每微帧」与定点小数位并不统一，
// Linux 的做法是先按名义值猜一个移位量并缓存，之后只接受落在合理窗口内的值。
//
// - f = 小端 32 位；3 字节 → 取低 24 位，4 字节 → 取低 28 位。
// - 名义值：高速 = ((rate << 10) + 62) / 125，全速 = ((rate << 13) + 62) / 125。
// - 首次收到时把 f 左移 / 右移到名义值的 [0.75, 1.5] 窗口并缓存移位量；
//   之后若 f 落在 [0.875, 1.5] 之外则视为无效并重置移位量重新测量。
class FeedbackTracker {
public:
    void Init(uint32_t nominalRateHz, uint32_t serviceIntervalUs) {
        nominalRateHz_ = nominalRateHz == 0 ? 48000 : nominalRateHz;
        highSpeed_ = serviceIntervalUs < 1000;
        count_ = 0;
        index_ = 0;
        validCount_ = 0;
        packets_ = 0;
        shift_ = 0;
        shiftValid_ = false;
        rateHz_ = nominalRateHz_;
        rateQ32_ = static_cast<uint64_t>(nominalRateHz_) << 32;
        lastValidNs_ = 0;
    }

    // 收到一个反馈包；有效时更新速率并返回 true。
    bool Update(const uint8_t* data, int length, uint64_t nowNs);

    uint32_t RateHz() const { return rateHz_; }
    // 供包调度使用的 Q32 定点速率（保留亚赫兹精度，避免高采样率下累计漂移）。
    uint64_t RateQ32() const { return rateQ32_; }
    uint64_t LastValidNs() const { return lastValidNs_; }
    uint32_t Packets() const { return packets_; }
    uint32_t ValidCount() const { return validCount_; }
    bool HasValue() const { return lastValidNs_ != 0; }

private:
    static constexpr int kWindow = 5;

    uint32_t Median() const;

    uint32_t nominalRateHz_ = 48000;
    bool highSpeed_ = true;
    int shift_ = 0;
    bool shiftValid_ = false;
    uint32_t window_[kWindow] = {0, 0, 0, 0, 0};
    uint64_t windowQ32_[kWindow] = {0, 0, 0, 0, 0};
    int count_ = 0;
    int index_ = 0;
    uint32_t rateHz_ = 48000;
    uint64_t rateQ32_ = 0;
    uint32_t packets_ = 0;
    uint32_t validCount_ = 0;
    uint64_t lastValidNs_ = 0;
};

}  // namespace usbdirect
