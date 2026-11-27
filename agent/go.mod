module mymac-agent

go 1.25.0

require (
	github.com/denisbrodbeck/machineid v1.0.1
	golang.org/x/sys v0.42.0
	mackit v0.0.0
)

replace mackit v0.0.0 => ./mackit
