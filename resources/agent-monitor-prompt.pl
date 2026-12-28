#!/usr/bin/perl
# AI Sessions — Claude Code UserPromptSubmit 훅 (이름 접두어 기능을 켰을 때만 설치).
#  · 확인함 한 단어만 보내면: 확인 시각을 적고 모델을 돌리지 않는다.
#  · 그 밖의 새 요청이면: 세션 이름 앞의 대기 접두어를 바로 뗀다.
# 요청을 막는 사고가 없도록, 조금이라도 이상하면 아무것도 출력하지 않고 0 으로 끝난다.
use strict;
use utf8;
use warnings;
use JSON::PP;
use Time::HiRes ();

my $out = eval {
  my $home = $ENV{HOME} or return;
  my $dir = $ENV{AGENT_MONITOR_DIR} || "$home/.vscode-agent-monitor";
  my $json = JSON::PP->new->utf8;
  my $slurp = sub { open(my $f, '<:raw', $_[0]) or return; local $/; my $s = <$f>; $s };

  my $cfg = $json->decode($slurp->("$dir/followup.json") // return);
  my $prefix = $cfg->{prefix} // '';
  return if $prefix eq '';
  my $in = $json->decode(do { local $/; binmode STDIN; <STDIN> });
  my ($sid, $prompt, $title) = map { $_ // '' } @$in{qw(session_id prompt session_title)};
  return unless $sid =~ /^[0-9A-Za-z-]+$/;

  (my $word = $prompt) =~ s/^\s+|\s+$//g;
  (my $bare = $title) =~ s/^(?:\Q$prefix\E\s+)+//;
  my $is_ack = $word eq ($cfg->{ackWord} // '');
  # 확장이 넣은 /rename <이 세션 이름> 앞에 그 순간 친 글자가 바로 붙어 보통 글로 제출된 경우 — 모델에 보내지 않는다
  my $garbled = $bare ne '' && $word =~ m{^\S{1,20}/rename (?:\Q$prefix\E )?\Q$bare\E$};
  my $titled = $bare ne $title;
  return unless $is_ack || $garbled || $titled;

  # 관제 세션은 표시 대상이 아니다. 거기서 "확인함" 은 실제 답일 수 있으니 손대지 않는다(어느 세션인지 모를 때도)
  my %skip = map { $_ => 1 } @{ $cfg->{excludeTmux} // [] };
  if (%skip) {
    my $known;
    for my $f (glob("\Q$home\E/.claude/sessions/*.json")) {
      my $s = eval { $json->decode($slurp->($f)) } or next;
      next unless ($s->{sessionId} // '') eq $sid;
      my ($tmux) = ($s->{tmux} // '') =~ /^(.*):@/;
      return if defined $tmux && $skip{$tmux};
      $known = 1;
    }
    return unless $known;
  }

  if ($is_ack) {
    mkdir $dir; mkdir "$dir/ack";
    my $tmp = "$dir/ack/$sid.tmp-$$";
    open(my $f, '>', $tmp) or return;
    printf $f "%.0f typed\n", Time::HiRes::time() * 1000;
    close($f) or return;
    rename($tmp, "$dir/ack/$sid") or return;
    return { decision => 'block', reason => "$word — 대기 표시를 끕니다" };
  }
  return { decision => 'block', reason => '세션 이름을 바꾸던 중에 글자가 섞였습니다. 지우고 다시 보내 주세요' } if $garbled;
  # 다른 세션의 메시지·백그라운드 완료 알림은 사람의 새 요청이 아니다
  return if $prompt =~ /^\s*<(?:cross-session-message|task-notification)\b/;
  return if $bare eq '';
  return { hookSpecificOutput => { hookEventName => 'UserPromptSubmit', sessionTitle => $bare } };
};
print JSON::PP->new->utf8->encode($out) if ref $out;
exit 0;
