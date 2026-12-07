#!/usr/bin/env perl
# it-runner.pl — 在超时保护下运行一条命令，并保证「退出前清理」一定执行。
#
# 为什么需要它：run-integration.sh 以前写的是 bash 的 `trap … EXIT` + `exec perl -e 'alarm …; exec @ARGV'`。
# exec 会把当前进程整个替换掉，EXIT trap 永远不会触发——每跑一次集成测试就泄漏一个隔离目录
# （实测 46 个 / 39M）。这里让 perl 进程自己活到结束，清理放在 END 块里：
# 正常结束、测试失败、超时被 ALRM 打断，END 都会执行。
#
# 用法：it-runner.pl <timeout秒> <要清理的目录> <命令> [参数…]
# 退出码：命令自己的退出码；超时 = 124（沿用 GNU timeout 的约定）。
#
# 退出码在 END 块里统一下发：超时走的是 ALRM 里的 die，不会回到脚本末尾的代码——
# 末尾再写 exit 124 是不会执行的（实测退出码是 perl die 的 4）。
use strict;
use warnings;
use File::Path qw(remove_tree);

my ($timeout, $iso_dir, @cmd) = @ARGV;
die "usage: it-runner.pl <timeout-sec> <dir-to-remove> <cmd> [args…]\n"
    unless defined $timeout && defined $iso_dir && @cmd;
$timeout = 0 + $timeout;
die "timeout must be a positive number of seconds\n" unless $timeout > 0;

my $timed_out = 0;
my $status    = -1;
my $child_pid;

# 负 pid = 整个进程组。子进程 fork 后自己 setpgrp 当组长（见下），所以 -$child_pid 恰好是
# 「测试进程 + 它 spawn 的隔离内核」这一组，不含本 perl 进程（它还得活着做清理）。
sub kill_group {
    my $sig = shift;
    return unless defined $child_pid;
    kill $sig, -$child_pid;    # 组已消失时只是返回 0，无害：这是退出前的兜底
}

$SIG{ALRM} = sub {
    $timed_out = 1;
    kill_group('KILL');
    die "integration test timed out after ${timeout}s\n";
};

$child_pid = fork();
die "fork failed: $!\n" unless defined $child_pid;
if ($child_pid == 0) {
    setpgrp(0, 0) or die "setpgrp failed: $!\n";
    exec { $cmd[0] } @cmd or die "exec failed: $!\n";
}

alarm $timeout;
waitpid($child_pid, 0);
$status = $?;
alarm 0;    # 已结束：撤掉定时，别在 END 里被误触发

END {
    # 无论怎么走到这里，都确保没有残留进程、没有残留目录
    kill_group('KILL');
    if (defined $iso_dir && length $iso_dir && -d $iso_dir) {
        eval { remove_tree($iso_dir) };
        print STDERR "[it-runner] cleanup failed for $iso_dir: $@\n" if $@;
    }
    # 统一在这里决定退出码
    if ($timed_out)             { exit 124; }
    if ($status < 0)            { exit 1; }               # 没跑到 waitpid（例如 fork 后被信号打断）
    if ($status & 127)          { exit 128 + ($status & 127); }   # 被信号杀死：128+信号号
    exit($status >> 8);
}
