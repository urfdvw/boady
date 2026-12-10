package io.github.urfdvw.boady;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;

/**
 * Foreground service while a board's serial port is open (spec「运行与保活」: "USB 连接期间开前台
 * 服务"). It keeps the app process, and with it the page doing the board's work, running
 * while boady is in the background. The page itself keeps its WebSocket to the backend.
 */
public final class BoardService extends Service {
    static final String CHANNEL = "board";
    private static final int ID = 1;

    static void update(Context c, boolean connected) {
        Intent i = new Intent(c, BoardService.class);
        if (connected) c.startForegroundService(i);
        else c.stopService(i);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, getString(R.string.channel_board), NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_launcher)
                .setContentTitle(getString(R.string.board_connected))
                .setContentText(getString(R.string.board_connected_text))
                .setContentIntent(open)
                .setOngoing(true)
                .build();
        startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
