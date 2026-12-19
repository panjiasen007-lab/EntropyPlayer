cmake_minimum_required(VERSION 3.22.1)
project(usbdirect CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# 自研 UAC 等时传输数据面：通过 usbdevfs 直接把 PCM 帧送上 USB DAC 的 OUT 等时端点，
# 绕开 AudioFlinger / ALSA。异步端点按反馈速率调度包长。
add_library(usbdirect SHARED
    jni_usbdirect.cpp
    usbdevfs_transport.cpp
    stream_engine.cpp
    feedback.cpp
)

target_compile_options(usbdirect PRIVATE -Wall -Wextra -O2)
target_link_libraries(usbdirect log)
