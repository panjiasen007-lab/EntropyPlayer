// 帧环形缓冲：Kotlin 写线程经 JNI 写入整帧，实时线程按包取帧。
#pragma once

#include <cstdint>
#include <cstring>
#include <mutex>
#include <vector>

namespace usbdirect {

class FrameRing {
public:
    void Init(uint32_t capacityFrames, uint32_t frameBytes) {
        capacityFrames_ = capacityFrames == 0 ? 1 : capacityFrames;
        frameBytes_ = frameBytes == 0 ? 1 : frameBytes;
        storage_.assign(static_cast<size_t>(capacityFrames_) * frameBytes_, 0);
        head_ = 0;
        level_ = 0;
    }

    // 返回实际接受的字节数（frameBytes 的整数倍）；缓冲已满时返回 0。
    int Write(const uint8_t* data, int size) {
        if (data == nullptr || size <= 0) return 0;
        const uint32_t frames = static_cast<uint32_t>(size) / frameBytes_;
        if (frames == 0) return 0;
        std::lock_guard<std::mutex> guard(mutex_);
        const uint32_t free = capacityFrames_ - level_;
        const uint32_t take = frames < free ? frames : free;
        if (take == 0) return 0;
        uint32_t tail = (head_ + level_) % capacityFrames_;
        uint32_t remaining = take;
        const uint8_t* source = data;
        while (remaining > 0) {
            const uint32_t chunk = remaining < capacityFrames_ - tail ? remaining : capacityFrames_ - tail;
            std::memcpy(storage_.data() + static_cast<size_t>(tail) * frameBytes_, source,
                        static_cast<size_t>(chunk) * frameBytes_);
            source += static_cast<size_t>(chunk) * frameBytes_;
            tail = (tail + chunk) % capacityFrames_;
            remaining -= chunk;
        }
        level_ += take;
        return static_cast<int>(take) * static_cast<int>(frameBytes_);
    }

    // 取最多 frames 帧到 dst；返回实际取到的帧数，不足部分由调用方补静音。
    uint32_t Read(uint8_t* dst, uint32_t frames) {
        if (dst == nullptr || frames == 0) return 0;
        std::lock_guard<std::mutex> guard(mutex_);
        const uint32_t take = frames < level_ ? frames : level_;
        if (take == 0) return 0;
        uint32_t remaining = take;
        uint8_t* target = dst;
        uint32_t cursor = head_;
        while (remaining > 0) {
            const uint32_t chunk = remaining < capacityFrames_ - cursor ? remaining : capacityFrames_ - cursor;
            std::memcpy(target, storage_.data() + static_cast<size_t>(cursor) * frameBytes_,
                        static_cast<size_t>(chunk) * frameBytes_);
            target += static_cast<size_t>(chunk) * frameBytes_;
            cursor = (cursor + chunk) % capacityFrames_;
            remaining -= chunk;
        }
        head_ = cursor;
        level_ -= take;
        return take;
    }

    uint32_t LevelFrames() const {
        std::lock_guard<std::mutex> guard(mutex_);
        return level_;
    }

    uint32_t CapacityFrames() const { return capacityFrames_; }

    void Clear() {
        std::lock_guard<std::mutex> guard(mutex_);
        head_ = 0;
        level_ = 0;
    }

private:
    mutable std::mutex mutex_;
    std::vector<uint8_t> storage_;
    uint32_t capacityFrames_ = 0;
    uint32_t frameBytes_ = 0;
    uint32_t head_ = 0;
    uint32_t level_ = 0;
};

}  // namespace usbdirect
