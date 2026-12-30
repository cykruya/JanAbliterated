# Builds only the CUDA backend module of the pinned llama.cpp's ggml.
# Options match build_ggml() in tauri-plugin-llamacpp/build.rs, so the module
# loads into the worker's ggml-base.dll.
cmake_minimum_required(VERSION 3.18)
project(jan_ggml_cuda C CXX)
add_subdirectory(${JAN_GGML_SRC} ggml)
