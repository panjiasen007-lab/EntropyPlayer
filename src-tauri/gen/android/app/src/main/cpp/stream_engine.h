// UAC 等时输出引擎：URB 环、实时提交 / 回收线程、包调度、反馈与统计。
#pragma once

#include <atomic>
#include <cstdint>
#include <thread>
#include <vector>

#include "feedback.h"
#include "frame_ring.h"
#include "packet_sched.h"
#include "stats.h"
#include "usbdevfs_transport.h"

namespace usbdirect {

struct StreamConfig {
    int fd = -1;
    uint8_t outEndpoint = 0;        // OUT 等时端点地址（含方向位）
    uint8_t feedbackEndpoint = 0;   // IN 反馈端点地址；0 表示没有反馈端点
    uint32_t rateHz = 0;
    uint32_t frameBytes = 0;        // 声道数 × 每采样槽字节数
    uint32_t channels = 2;          // 声道数（DoP 静音填充需要按帧交替标记）
    uint32_t sampleBytes = 3;       // 每采样槽字节数（3 = s24le，4 = 左对齐 s32le / 原生 DSD）
    /// 0 = PCM（补 0），1 = DoP（补 0x05 / 0xFA 标记静音），2 = 原生 DSD（补 0x69 静音）。
    uint32_t dsdMode = 0;
    uint32_t maxPacketBytes = 0;
    uint32_t packetsPerUrb = 0;
    uint32_t urbCount = 0;
    uint32_t ringFrames = 0;
    uint32_t feedbackPacketBytes = 0;
    uint32_t feedbackIntervalUs = 0;
    uint32_t serviceIntervalUs = 0; // 数据端点服务间隔
    uint8_t interfaceNumber = 0;    // 流接口号（重新锁定时切备用设置用）
    uint8_t altSetting = 0;         // 流接口备用设置
};

class StreamEngine {
public:
    // 参数非法或 URB 分配失败时返回 nullptr。
    static StreamEngine* Create(const StreamConfig& config);
    ~StreamEngine();

    bool Start();
    void SetRunning(bool running);
    // 写入整帧；返回接受的字节数（0 = 缓冲已满，-1 = 引擎未在运行）。
    int Write(const uint8_t* data, int size);
    void MarkEndOfStream();
    // 停止并回收全部 URB；返回 true 表示所有 URB 已回到用户态（此时才允许关闭 fd）。
    bool Stop(int timeoutMs);
    // 仅在 Stop 成功后释放资源；返回 true 表示已释放、对象可以安全 delete。
    // 仍有 URB 留在内核时必须返回 false：内核完成 URB 时会写回用户态 URB 与缓冲，
    // 提前释放会造成堆破坏（表现为莫名其妙的 URB 错误、计数错乱甚至崩溃）。
    bool Destroy();
    void ReadStats(int64_t* out) const;

private:
    explicit StreamEngine(const StreamConfig& config);

    void ThreadMain();
    void FillDataUrb(IsoUrb* holder);
    // 欠载 / 暂停时补 DoP 静音：0x05 / 0xFA 标记必须逐帧交替，否则 DAC 会掉 DSD 锁定。
    void FillDopSilence(uint8_t* dst, uint32_t frames);
    // 把刚从环形缓冲读出的 DoP 帧标记对齐到本引擎的交替相位（静音 ↔ 数据切换时最容易掉锁）。
    void AlignDopMarkers(uint8_t* dst, uint32_t frames);
    void HandleCompleted(IsoUrb* holder);
    bool SubmitUrb(IsoUrb* holder);
    void NoteTransportError(int err);
    // 把流重新初始化（丢弃在飞 URB → 备用设置回 0 → 重新切到目标备用设置 → 清 halt）。
    // DAC 掉锁后只有重新初始化才会重新出声，等价于用户手动「暂停一下再恢复」。
    void RelockStream();
    void FreeUrbs();

    StreamConfig config_;
    UsbdevfsTransport transport_;
    FrameRing ring_;
    PacketScheduler scheduler_;
    FeedbackTracker feedback_;
    std::vector<IsoUrb*> dataUrbs_;
    std::vector<IsoUrb*> feedbackUrbs_;
    std::thread thread_;

    std::atomic<bool> running_{false};
    std::atomic<bool> stopRequested_{false};
    std::atomic<bool> endOfStream_{false};
    std::atomic<int> state_{kStateIdle};

    // 以下计数只在实时线程写、读统计时读；用原子量保证跨线程可见。
    std::atomic<int64_t> framesWritten_{0};
    std::atomic<int64_t> framesDelivered_{0};
    std::atomic<int64_t> framesLost_{0};
    std::atomic<int64_t> urbsSubmitted_{0};
    std::atomic<int64_t> urbsCompleted_{0};
    std::atomic<int64_t> urbErrors_{0};
    std::atomic<int64_t> transportErrors_{0};
    std::atomic<int64_t> lastErrno_{0};
    std::atomic<int64_t> underrunFrames_{0};
    std::atomic<int64_t> packetErrorFrames_{0};
    std::atomic<int64_t> haltRecoveries_{0};
    std::atomic<int64_t> stuckRecoveries_{0};
    std::atomic<int64_t> foreignUrbs_{0};
    std::atomic<int64_t> relocks_{0};
    std::atomic<int64_t> submitFailures_{0};
    std::atomic<int> pending_{0};
    int64_t urbsTimedOut_ = 0;
    uint64_t stopDeadlineNs_ = 0;
    uint64_t failedDeadlineNs_ = 0;
    // 以下三个只在实时线程读写，不做原子化。
    int consecutiveTransportErrors_ = 0;
    uint64_t lastReapNs_ = 0;
    uint64_t lastRecoverNs_ = 0;
    bool destroyed_ = false;
    // 下一个 DoP 静音帧应使用的标记（false = 0x05，true = 0xFA）。
    bool dopMarkerPhase_ = false;
    // DAC 实际收到的最后一帧 DoP 标记：丢包后按它重新对齐发送相位。
    uint8_t dopLastDelivered_ = 0x05;
};

}  // namespace usbdirect
