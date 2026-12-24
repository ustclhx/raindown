#!/bin/sh
# 假的平台小程序（add-platform-progress 的测试用）：把测试准备好的输出原样给出，并记下被怎么调用。
# 用法：fake-platform.sh <目录> <名字> [游标或事项] [上一条记录]；输出取自 <目录>/<名字>[-<第三项>][-<第四项>].json，没有就报错退出。
name=$2${3:+-$3}${4:+-$4}
echo "$name" >>"$1/calls"
cat "$1/$name.json" || { echo "stderr-mark" >&2; exit 3; }
