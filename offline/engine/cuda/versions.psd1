@{
  # The last CUDA 12 toolkit: it still compiles for Maxwell (sm_50) and already
  # knows Blackwell (sm_120/121), so one build covers every GPU CUDA 12 ever
  # supported. The runtime works with any driver from 527.41 on.
  Release = '12.9.1'
  Toolkit = '12.9'

  # Every desktop, workstation and datacenter architecture gets native code
  # ("real"). Upstream ships several of these as PTX only, and PTX from a 12.9
  # toolkit is rejected by any driver older than the toolkit, which is exactly
  # what an older Windows 10 is likely to have. 50 and 90 carry PTX as well, so
  # an architecture not listed here can still JIT.
  #   50 Maxwell (runs on 52)      60 GP100         61 GTX 10xx, Quadro P
  #   70 Volta                     75 Turing        80 A100
  #   86 RTX 30xx                  89 RTX 40xx      90 Hopper
  #   120/121 RTX 50xx, RTX PRO Blackwell, DGX Spark
  Archs = '50;60-real;61-real;70-real;75-real;80-real;86-real;89-real;90;120a-real;121a-real'
}
